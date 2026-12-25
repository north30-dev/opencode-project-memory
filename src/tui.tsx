/**
 * TUI 插件入口（package.json 的 `./tui` 导出）。
 *
 * 负责自动订阅 `project-memory` RPC 的 `searchRequested` 事件，在事件属于当前会话时
 * 打开 `session.panel` 侧面板。面板内置搜索框与模式/范围选择；空参数命令进入
 * 交互式编辑态，带查询词则直接展示结果。面板只读，不直接访问文件系统，
 * 所有数据都经宿主生成的 OpenCode client 回到服务端。
 */
import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show } from "solid-js"
import { Plugin } from "@opencode/plugin/tui"
import type { Context, PanelInput } from "@opencode/plugin/tui/context"
import type { InputRenderable, ScrollBoxRenderable } from "@opentui/core"
import { MemoryRpc } from "./rpc.ts"
import type { SearchMode, SearchScope } from "./memory/search/types.ts"
import {
  createTuiSearchController,
  formatTuiHitTitle,
  formatTuiLines,
  highlightTuiSegments,
  initialTuiSearchState,
  parseTuiSearchEvent,
  TUI_SEARCH_MODES,
  TUI_SEARCH_PANEL_NAME,
  TUI_SEARCH_SCOPES,
} from "./tui/state.ts"
import type { TuiSearchController, TuiSearchState } from "./tui/state.ts"
import {
  createTuiEmbeddingController,
  initialTuiEmbeddingState,
  parseTuiEmbeddingEvent,
  TUI_EMBEDDING_BUTTONS,
  TUI_EMBEDDING_FIELDS,
  TUI_EMBEDDING_PANEL_NAME,
} from "./tui/embedding-state.ts"
import type {
  TuiEmbeddingButton,
  TuiEmbeddingController,
  TuiEmbeddingField,
  TuiEmbeddingState,
} from "./tui/embedding-state.ts"

/** 面板内键盘焦点区域：结果区、查询框或三个选项字段。 */
type SearchFocus = "panel" | "query" | "mode" | "scope"
const FOCUS_ORDER: readonly SearchFocus[] = ["panel", "query", "mode", "scope"]

/** 在数组中循环取下一个值；空数组返回原值。 */
function cycleValue<T>(values: readonly T[], current: T, delta: number): T {
  if (values.length === 0) return current
  const index = values.indexOf(current)
  const base = index < 0 ? 0 : index
  return values[(base + delta + values.length) % values.length] ?? current
}

export default Plugin.define({
  id: "project.memory.tui",
  setup(context: Context) {
    // 宿主提供的 RPC 客户端：方法与事件都按 MemoryRpc 契约做类型校验。
    const rpc = context.client.rpc(MemoryRpc)
    const [state, setState] = createSignal<TuiSearchState>(initialTuiSearchState())

    /** 当前 TUI 所在 location 的 RPC 选项；没有 location 时不传。 */
    const rpcOptions = () => {
      const location = context.location ?? context.data.location.default()
      return location.directory === "" ? undefined : { location: { directory: location.directory } }
    }

    const controller: TuiSearchController = createTuiSearchController({
      search: (request) => rpc.search(request, rpcOptions()),
      onChange: (next) => setState(next),
    })

    const [embeddingState, setEmbeddingState] = createSignal<TuiEmbeddingState>(
      initialTuiEmbeddingState(),
    )
    // 确认弹窗打开期间禁用面板按键层，否则全局 priority=100 的 Enter/Esc 会抢占弹窗按键。
    const [confirmOpen, setConfirmOpen] = createSignal(false)
    const embeddingController: TuiEmbeddingController = createTuiEmbeddingController({
      status: (sessionID) => rpc.embeddingStatus({ sessionID }, rpcOptions()),
      save: (input) =>
        rpc.saveEmbeddingConfig(
          input as Parameters<typeof rpc.saveEmbeddingConfig>[0],
          rpcOptions(),
        ),
      clear: (input) =>
        rpc.clearEmbeddingConfig(
          input as Parameters<typeof rpc.clearEmbeddingConfig>[0],
          rpcOptions(),
        ),
      test: (input) =>
        rpc.testEmbedding(input as Parameters<typeof rpc.testEmbedding>[0], rpcOptions()),
      reindex: (input) =>
        rpc.reindexEmbedding(input as Parameters<typeof rpc.reindexEmbedding>[0], rpcOptions()),
      confirm: async (title, message, confirmLabel) => {
        setConfirmOpen(true)
        try {
          return await context.ui.dialog.confirm({
            title,
            message,
            label: { confirm: confirmLabel ?? "确认", cancel: "取消" },
          })
        } finally {
          setConfirmOpen(false)
        }
      },
      onChange: (next) => setEmbeddingState(next),
      toast: (variant, message) => {
        context.ui.toast.show({
          title: "项目记忆",
          message,
          variant: variant === "error" ? "error" : variant,
        })
      },
    })

    /** 渲染回调的命中元素 id；同时用于键盘选中项自动滚动到可见位置。 */
    const hitElementID = (sessionID: string, index: number) =>
      `${TUI_SEARCH_PANEL_NAME}-${sessionID}-hit-${index}`

    // 定义在 setup 内以捕获 context/controller/state，避免额外全局状态导致多实例串扰。
    function SearchPanel(props: { readonly panel: PanelInput }) {
      const theme = context.theme
      const accent = theme.hue.accent[500]
      const border = theme.border.base
      const raised = theme.background.raised.base
      // 用信号持有 OpenTUI 组件引用：条件渲染（Show）重新挂载输入框时 effect 能再次执行，
      // 避免 ref 变量在首次 effect 之后才赋值导致输入框永远不聚焦。
      const [scrollboxEl, setScrollboxEl] = createSignal<ScrollBoxRenderable>()
      const [inputEl, setInputEl] = createSignal<InputRenderable>()
      const [focusArea, setFocusArea] = createSignal<SearchFocus>(
        state().status === "editing" ? "query" : "panel",
      )

      // 仅在状态切换时调整焦点：编辑态聚焦搜索框，结果/加载态交回结果区快捷键；
      // 用 memo + on 只追踪状态字符串，避免选择值变化或面板焦点变化重置焦点。
      const status = createMemo(() => state().status)
      createEffect(
        on(status, (current) => {
          if (current === "editing") {
            // 空参数命令打开时确保宿主面板拿到输入焦点，否则输入框无法接收按键。
            if (!props.panel.focused) props.panel.focus()
            setFocusArea("query")
          } else if (current === "loading" || current === "ready" || current === "error") {
            // 仅从查询框提交/外部事件进入搜索时把焦点交给结果区；
            // 在模式/范围字段上左右切换选项会触发重搜，必须保留该字段的焦点。
            setFocusArea((previous) => (previous === "query" ? "panel" : previous))
          }
        }),
      )

      // 宿主面板获得输入且焦点在查询框时才聚焦 OpenTUI 输入组件；其他字段用 keymap 处理。
      createEffect(() => {
        const element = inputEl()
        if (!element) return
        if (props.panel.focused && focusArea() === "query") {
          element.focus()
        } else {
          element.blur()
        }
      })

      /** 点击查询区域时先让宿主面板取得焦点，再切到查询字段。 */
      const activateQuery = () => {
        if (!props.panel.focused) props.panel.focus()
        setFocusArea("query")
      }

      const cycleFocus = () => {
        setFocusArea(cycleValue(FOCUS_ORDER, focusArea(), 1))
      }

      const cycleOption = (field: "mode" | "scope", delta: number) => {
        const current = state()
        if (field === "mode") {
          controller.setMode(cycleValue(TUI_SEARCH_MODES, current.mode, delta))
        } else {
          controller.setScope(cycleValue(TUI_SEARCH_SCOPES, current.scope, delta))
        }
      }

      const optionRow = <T extends string | number>(
        label: string,
        field: "mode" | "scope",
        options: readonly T[],
        current: T,
        onSelect: (value: T) => void,
      ) => (
        <box flexDirection="row" gap={1} alignItems="center" flexShrink={0}>
          <text fg={focusArea() === field ? accent : theme.text.muted}>{label}</text>
          <For each={options}>
            {(option) => {
              const selected = () => option === current
              return (
                <text
                  fg={selected() ? accent : theme.text.muted}
                  bg={selected() ? raised : undefined}
                  onMouseDown={() => {
                    setFocusArea(field)
                    if (!selected()) onSelect(option)
                  }}
                >
                  {selected() ? `[${String(option)}]` : ` ${String(option)} `}
                </text>
              )
            }}
          </For>
        </box>
      )

      // 面板拥有输入期间生效；层工厂依赖 focusArea/state，焦点或状态变化时自动更新命令集。
      context.keymap.layer(() => {
        const focus = focusArea()
        const commands = [
          {
            id: "project.memory.search.tab",
            title: "切换搜索字段",
            bind: "tab",
            run: () => cycleFocus(),
          },
          {
            id: "project.memory.search.close",
            title: "关闭记忆搜索",
            bind: "escape",
            run: () => props.panel.close(),
          },
        ]
        if (focus === "mode" || focus === "scope") {
          commands.push(
            {
              id: "project.memory.search.option-prev",
              title: "上一个选项",
              bind: "left",
              run: () => cycleOption(focus, -1),
            },
            {
              id: "project.memory.search.option-next",
              title: "下一个选项",
              bind: "right",
              run: () => cycleOption(focus, 1),
            },
            {
              id: "project.memory.search.submit",
              title: "执行搜索",
              bind: "enter",
              run: () => {
                setFocusArea("panel")
                controller.submit()
              },
            },
          )
        } else if (focus === "panel") {
          commands.push(
            {
              id: "project.memory.search.up",
              title: "上一条结果",
              bind: "up",
              run: () => controller.selectPrev(),
            },
            {
              id: "project.memory.search.k",
              title: "上一条结果",
              bind: "k",
              run: () => controller.selectPrev(),
            },
            {
              id: "project.memory.search.down",
              title: "下一条结果",
              bind: "down",
              run: () => controller.selectNext(),
            },
            {
              id: "project.memory.search.j",
              title: "下一条结果",
              bind: "j",
              run: () => controller.selectNext(),
            },
            {
              id: "project.memory.search.pageup",
              title: "向上滚动",
              bind: "pageup",
              run: () => scrollboxEl()?.scrollBy({ x: 0, y: -6 }),
            },
            {
              id: "project.memory.search.pagedown",
              title: "向下滚动",
              bind: "pagedown",
              run: () => scrollboxEl()?.scrollBy({ x: 0, y: 6 }),
            },
            {
              id: "project.memory.search.retry",
              title: "重试搜索",
              bind: "r",
              run: () => controller.retry(),
            },
            {
              id: "project.memory.search.edit",
              title: "编辑搜索词",
              bind: "/",
              run: () => activateQuery(),
            },
            {
              id: "project.memory.search.fullscreen",
              title: "切换全屏",
              bind: "f",
              run: () => props.panel.toggleFullscreen(),
            },
            {
              id: "project.memory.search.close-q",
              title: "关闭记忆搜索",
              bind: "q",
              run: () => props.panel.close(),
            },
          )
        }
        // 提高优先级并用 global 模式，确保焦点在输入框时 Tab/方向键仍由面板字段切换接管；
        // 仅面板真正聚焦时启用，避免面板打开但焦点在输入框/会话时抢占全局按键。
        return {
          mode: "global",
          priority: 100,
          enabled: () => props.panel.focused && !confirmOpen(),
          commands,
        }
      })

      // 选中项变化时把它滚入可视区域；子元素尚未挂载时 scrollChildIntoView 会忽略。
      createEffect(() => {
        const current = state()
        const box = scrollboxEl()
        if (!box || current.status !== "ready" || current.hits.length === 0) return
        box.scrollChildIntoView(hitElementID(current.sessionID, current.selected), {
          align: "nearest",
        })
      })

      const hint = () => {
        const focus = focusArea()
        if (focus === "query") {
          return "输入关键词 · Enter 搜索 · Tab 切换字段 · Esc 关闭"
        }
        if (focus === "mode" || focus === "scope") {
          return "←/→ 选择 · Enter 搜索 · Tab 切换字段 · Esc 关闭"
        }
        if (state().status === "ready") {
          return "↑/↓ 或 k/j 移动 · PgUp/PgDn 滚动 · r 重试 · / 编辑 · f 全屏 · Esc 关闭"
        }
        return "Tab 切换字段 · / 编辑搜索词 · f 全屏 · Esc 关闭"
      }

      return (
        <box
          flexDirection="column"
          flexGrow={1}
          flexShrink={1}
          minHeight={0}
          overflow="hidden"
          padding={1}
          gap={1}
          backgroundColor={theme.background.base}
        >
          <box flexDirection="row" justifyContent="space-between" gap={1} flexShrink={0}>
            <text fg={theme.text.base}>项目记忆 · 搜索</text>
            <box flexDirection="row" gap={2}>
              <text fg={theme.text.muted} onMouseDown={() => props.panel.toggleFullscreen()}>
                [F] 全屏
              </text>
              <text fg={theme.text.muted} onMouseDown={() => props.panel.close()}>
                [Esc] 关闭
              </text>
            </box>
          </box>

          <Show when={state().status === "idle"}>
            <text fg={theme.text.muted} flexShrink={0}>
              在会话中执行 /memory-search 打开搜索
            </text>
          </Show>

          <Show when={state().status !== "idle"}>
            <box
              flexDirection="row"
              gap={1}
              alignItems="center"
              flexShrink={0}
              onMouseDown={() => activateQuery()}
            >
              <text fg={focusArea() === "query" ? accent : theme.text.muted}>查询</text>
              <box
                flexGrow={1}
                flexShrink={1}
                border={true}
                borderStyle="single"
                borderColor={focusArea() === "query" ? accent : border}
                paddingLeft={1}
                paddingRight={1}
              >
                <input
                  ref={(element: InputRenderable) => setInputEl(element)}
                  focused={props.panel.focused && focusArea() === "query"}
                  value={state().query}
                  placeholder="输入关键词后按 Enter 搜索"
                  flexGrow={1}
                  backgroundColor={raised}
                  focusedBackgroundColor={raised}
                  textColor={theme.text.base}
                  focusedTextColor={theme.text.base}
                  placeholderColor={theme.text.faint}
                  onInput={(value: string) => controller.setQuery(value)}
                  onSubmit={(value: string) => {
                    controller.setQuery(value)
                    controller.submit()
                  }}
                />
              </box>
            </box>

            {optionRow<SearchMode>("模式", "mode", TUI_SEARCH_MODES, state().mode, (value) =>
              controller.setMode(value),
            )}
            {optionRow<SearchScope>("范围", "scope", TUI_SEARCH_SCOPES, state().scope, (value) =>
              controller.setScope(value),
            )}
          </Show>

          <Show when={state().status === "loading"}>
            <text fg={theme.text.feedback.info.base} flexShrink={0}>
              搜索中…
            </text>
          </Show>

          <Show when={state().status === "error"}>
            <text fg={theme.text.feedback.error.base} wrapMode="word" flexShrink={0}>
              {state().error.startsWith("搜索失败：")
                ? state().error
                : `搜索失败：${state().error}`}
            </text>
          </Show>

          <Show when={state().status === "ready"}>
            <Show when={state().degraded}>
              <text fg={theme.text.feedback.warning.base} wrapMode="word" flexShrink={0}>
                语义/混合检索不可用，已降级为关键词检索
              </text>
            </Show>
            <text fg={theme.text.muted} flexShrink={0}>
              {state().hits.length === 0 ? "没有匹配结果" : `找到 ${state().hits.length} 条结果`}
            </text>
            <Show when={state().hits.length > 0}>
              <scrollbox
                ref={(element: ScrollBoxRenderable) => setScrollboxEl(element)}
                flexGrow={1}
                flexShrink={1}
                minHeight={0}
                scrollY={true}
                focused={props.panel.focused && focusArea() === "panel"}
                backgroundColor={theme.background.base}
              >
                <For each={state().hits}>
                  {(hit, index) => {
                    const selected = () => state().selected === index()
                    const title = formatTuiHitTitle(hit)
                    const lines = formatTuiLines(hit.lines)
                    const location = `${hit.path}${lines === "" ? "" : `:${lines}`}`
                    return (
                      <box
                        id={hitElementID(state().sessionID, index())}
                        flexDirection="column"
                        flexShrink={0}
                        marginBottom={1}
                        padding={1}
                        gap={0}
                        border={true}
                        borderStyle="single"
                        borderColor={selected() ? accent : border}
                        backgroundColor={selected() ? raised : undefined}
                      >
                        <text
                          fg={selected() ? accent : theme.text.muted}
                          wrapMode="none"
                          truncate={true}
                        >
                          {location}
                        </text>
                        <Show when={title !== ""}>
                          <text fg={theme.text.faint}>{title}</text>
                        </Show>
                        <text fg={theme.text.base} wrapMode="word">
                          <For each={highlightTuiSegments(hit.snippet, state().query)}>
                            {(segment) =>
                              segment.match ? (
                                <span
                                  style={
                                    { fg: accent, bold: true } as unknown as Record<string, never>
                                  }
                                >
                                  {segment.text}
                                </span>
                              ) : (
                                <span>{segment.text}</span>
                              )
                            }
                          </For>
                        </text>
                      </box>
                    )
                  }}
                </For>
              </scrollbox>
            </Show>
          </Show>

          <text fg={theme.text.faint} flexShrink={0}>
            {hint()}
          </text>
        </box>
      )
    }

    const embeddingFieldPlaceholder = (field: TuiEmbeddingField): string => {
      if (field === "baseURL") return "https://api.example.com/v1"
      if (field === "model") return "text-embedding-3-small"
      if (field === "apiKey") return "API key（留空保持不变）"
      if (field === "apiKeyEnv") return "环境变量名（可选）"
      if (field === "batchSize") return "32"
      if (field === "timeoutMs") return "30000"
      if (field === "maxRetries") return "1"
      if (field === "minScore") return "留空自动（自适应阈值）"
      return ""
    }

    const embeddingButtonLabel = (button: TuiEmbeddingButton): string => {
      if (button === "save") return "保存"
      if (button === "clearApiKey") return "清除 API key"
      if (button === "clearConfig") return "清除运行时配置"
      if (button === "test") return "测试连接"
      if (button === "sync") return "同步索引"
      if (button === "fullReindex") return "强制全量重建"
      return "刷新"
    }

    // 定义在 setup 内以捕获 context/controller/state，避免额外全局状态导致多实例串扰。
    function EmbeddingPanel(props: { readonly panel: PanelInput }) {
      const theme = context.theme
      const accent = theme.hue.accent[500]
      const border = theme.border.base
      const raised = theme.background.raised.base
      const [scrollboxEl, setScrollboxEl] = createSignal<ScrollBoxRenderable>()

      onMount(() => {
        if (!props.panel.focused) props.panel.focus()
      })
      // 面板关闭/地形切换时停止后台任务轮询。
      onCleanup(() => embeddingController.stopPolling())

      const isButtonFocus = () =>
        (TUI_EMBEDDING_BUTTONS as readonly string[]).includes(embeddingState().focus)

      /** 点击字段/按钮时先让宿主面板取得输入焦点。 */
      const activate = () => {
        if (!props.panel.focused) props.panel.focus()
      }

      context.keymap.layer(() => {
        const focus = embeddingState().focus
        const buttonFocus = (TUI_EMBEDDING_BUTTONS as readonly string[]).includes(focus)
        const commands = [
          {
            id: "project.memory.embedding.tab",
            title: "切换配置字段",
            bind: "tab",
            run: () => {
              activate()
              embeddingController.focusNext()
            },
          },
          {
            id: "project.memory.embedding.close",
            title: "关闭向量检索设置",
            bind: "escape",
            run: () => {
              embeddingController.stopPolling()
              props.panel.close()
            },
          },
        ]
        if (buttonFocus) {
          commands.push(
            {
              id: "project.memory.embedding.prev",
              title: "上一个按钮",
              bind: "left",
              run: () => embeddingController.moveButton(-1),
            },
            {
              id: "project.memory.embedding.up",
              title: "上一个按钮",
              bind: "up",
              run: () => embeddingController.moveButton(-1),
            },
            {
              id: "project.memory.embedding.next",
              title: "下一个按钮",
              bind: "right",
              run: () => embeddingController.moveButton(1),
            },
            {
              id: "project.memory.embedding.down",
              title: "下一个按钮",
              bind: "down",
              run: () => embeddingController.moveButton(1),
            },
            {
              id: "project.memory.embedding.activate",
              title: "执行按钮",
              bind: "enter",
              run: () => embeddingController.activate(),
            },
            {
              id: "project.memory.embedding.refresh",
              title: "刷新状态",
              bind: "r",
              run: () => embeddingController.refresh(),
            },
            {
              id: "project.memory.embedding.close-q",
              title: "关闭向量检索设置",
              bind: "q",
              run: () => {
                embeddingController.stopPolling()
                props.panel.close()
              },
            },
          )
        }
        return {
          mode: "global",
          priority: 100,
          enabled: () => props.panel.focused && !confirmOpen(),
          commands,
        }
      })

      const hint = () => {
        if (isButtonFocus()) return "←/→ 或 ↑/↓ 选择按钮 · Enter 执行 · r 刷新 · Esc 关闭"
        return "输入配置值 · Tab 切换字段/按钮 · Esc 关闭"
      }

      const configLine = () => {
        const data = embeddingState().data
        if (!data) return ""
        const c = data.config
        return `配置：${c.configured ? "已配置" : "未配置"} · 来源：${c.source} · API key：${
          c.apiKeyConfigured ? c.apiKeySource : "未配置"
        } · 存储：${c.storageAvailable ? "可用" : "不可用"}`
      }

      const indexLine = () => {
        const data = embeddingState().data
        if (!data) return ""
        const i = data.index
        if (!i.exists) return "索引：尚未建立"
        return `索引：${i.corrupt ? "已损坏" : "正常"} · ${i.chunks} 片段 · ${i.dim ?? "—"} 维 · 模型 ${
          i.model ?? "—"
        } · ${i.matchesConfig ? "与当前配置匹配" : "需要重建"}`
      }

      const jobLine = () => {
        const data = embeddingState().data
        if (!data) return ""
        const j = data.job
        return `任务：${j.state} · 模式 ${j.mode ?? "—"} · ${j.processed}/${j.total}${
          j.error ? ` · ${j.error}` : ""
        }`
      }

      const testLine = () => {
        const test = embeddingState().test
        if (test.status === "testing") return "正在测试连接…"
        if (test.status !== "done") return ""
        if (test.result?.ok) {
          const base =
            test.result.dim !== undefined
              ? `连接成功：${test.result.dim} 维，耗时 ${test.result.elapsedMs} ms`
              : `连接成功，耗时 ${test.result.elapsedMs} ms`
          return test.result.models.length > 0
            ? `${base} · 可用嵌入模型：${test.result.models.join(", ")}`
            : `${base} · 未发现嵌入模型`
        }
        return `连接测试失败：${test.error || test.result?.error || ""}`
      }

      const renderField = (field: TuiEmbeddingField) => {
        const focused = () => props.panel.focused && embeddingState().focus === field
        return (
          <box flexDirection="row" gap={1} alignItems="center" flexShrink={0}>
            <text fg={embeddingState().focus === field ? accent : theme.text.muted}>{field}</text>
            <box
              flexGrow={1}
              flexShrink={1}
              border={true}
              borderStyle="single"
              borderColor={embeddingState().focus === field ? accent : border}
              paddingLeft={1}
              paddingRight={1}
              onMouseDown={() => {
                activate()
                embeddingController.setFocus(field)
              }}
            >
              <input
                focused={focused()}
                value={embeddingState().form[field]}
                placeholder={embeddingFieldPlaceholder(field)}
                flexGrow={1}
                backgroundColor={raised}
                focusedBackgroundColor={raised}
                textColor={theme.text.base}
                focusedTextColor={theme.text.base}
                placeholderColor={theme.text.faint}
                onInput={(value: string) => embeddingController.setField(field, value)}
                onSubmit={(value: string) => {
                  embeddingController.setField(field, value)
                  embeddingController.save()
                }}
              />
            </box>
          </box>
        )
      }

      const renderButton = (button: TuiEmbeddingButton) => {
        const focused = () => embeddingState().focus === button
        return (
          <text
            fg={focused() ? accent : theme.text.muted}
            bg={focused() ? raised : undefined}
            onMouseDown={() => {
              activate()
              embeddingController.setFocus(button)
              embeddingController.activate()
            }}
          >
            {focused() ? `[${embeddingButtonLabel(button)}]` : ` ${embeddingButtonLabel(button)} `}
          </text>
        )
      }

      return (
        <box
          flexDirection="column"
          flexGrow={1}
          flexShrink={1}
          minHeight={0}
          overflow="hidden"
          padding={1}
          gap={1}
          backgroundColor={theme.background.base}
        >
          <box flexDirection="row" justifyContent="space-between" gap={1} flexShrink={0}>
            <text fg={theme.text.base}>项目记忆 · 向量检索设置</text>
            <box flexDirection="row" gap={2}>
              <text fg={theme.text.muted} onMouseDown={() => props.panel.toggleFullscreen()}>
                [F] 全屏
              </text>
              <text
                fg={theme.text.muted}
                onMouseDown={() => {
                  embeddingController.stopPolling()
                  props.panel.close()
                }}
              >
                [Esc] 关闭
              </text>
            </box>
          </box>

          <Show when={embeddingState().status === "loading" && !embeddingState().data}>
            <text fg={theme.text.muted} flexShrink={0}>
              正在加载 embedding 状态…
            </text>
          </Show>
          <Show when={embeddingState().error !== ""}>
            <text fg={theme.text.feedback.error.base} wrapMode="word" flexShrink={0}>
              {embeddingState().error}
            </text>
          </Show>
          <Show when={embeddingState().operationError !== ""}>
            <text fg={theme.text.feedback.error.base} wrapMode="word" flexShrink={0}>
              操作失败：{embeddingState().operationError}
            </text>
          </Show>
          <Show when={embeddingState().notice !== ""}>
            <text fg={theme.text.feedback.info.base} wrapMode="word" flexShrink={0}>
              {embeddingState().notice}
            </text>
          </Show>
          <Show when={testLine() !== ""}>
            <text
              fg={
                embeddingState().test.result?.ok
                  ? theme.text.feedback.success.base
                  : theme.text.feedback.error.base
              }
              wrapMode="word"
              flexShrink={0}
            >
              {testLine()}
            </text>
          </Show>

          <scrollbox
            ref={(element: ScrollBoxRenderable) => setScrollboxEl(element)}
            flexGrow={1}
            flexShrink={1}
            minHeight={0}
            scrollY={true}
            focused={props.panel.focused && isButtonFocus()}
            backgroundColor={theme.background.base}
          >
            <box flexDirection="column" gap={1} flexShrink={0}>
              <text fg={theme.text.faint} wrapMode="word">
                全局配置（所有项目共享，保存后立即生效）；apiKey 存入 OpenCode
                插件存储，留空保存保持已有 key。
              </text>
              <For each={TUI_EMBEDDING_FIELDS}>{(field) => renderField(field)}</For>
              <box flexDirection="row" gap={1} flexWrap="wrap">
                <For each={TUI_EMBEDDING_BUTTONS.slice(0, 4)}>
                  {(button) => renderButton(button)}
                </For>
              </box>
              <box flexDirection="row" gap={1} flexWrap="wrap">
                <For each={TUI_EMBEDDING_BUTTONS.slice(4)}>{(button) => renderButton(button)}</For>
              </box>
              <Show when={embeddingState().data}>
                <box flexDirection="column" gap={0} flexShrink={0}>
                  <text fg={theme.text.base} wrapMode="word">
                    {configLine()}
                  </text>
                  <Show
                    when={
                      embeddingState().data?.config.baseURL || embeddingState().data?.config.model
                    }
                  >
                    <text fg={theme.text.muted} wrapMode="word">
                      {embeddingState().data?.config.baseURL ?? ""}
                      {" · "}
                      {embeddingState().data?.config.model ?? ""}
                      {embeddingState().data?.config.apiKeyEnv
                        ? ` · env:${embeddingState().data?.config.apiKeyEnv}`
                        : ""}
                    </text>
                  </Show>
                  <text
                    fg={
                      embeddingState().data?.index.corrupt ||
                      (embeddingState().data?.index.exists &&
                        !embeddingState().data?.index.matchesConfig)
                        ? theme.text.feedback.warning.base
                        : theme.text.base
                    }
                    wrapMode="word"
                  >
                    {indexLine()}
                  </text>
                  <Show when={embeddingState().data?.index.exists}>
                    <text fg={theme.text.faint} wrapMode="word">
                      {embeddingState().data?.index.path}
                      {embeddingState().data?.index.updatedAt
                        ? ` · 更新于 ${new Date(embeddingState().data?.index.updatedAt ?? 0).toLocaleString()}`
                        : ""}
                    </text>
                  </Show>
                  <Show
                    when={
                      embeddingState().data?.index.exists &&
                      !embeddingState().data?.index.matchesConfig &&
                      embeddingState().data?.config.configured
                    }
                  >
                    <text fg={theme.text.feedback.warning.base} wrapMode="word">
                      索引与当前配置不匹配，请同步索引或强制全量重建。
                    </text>
                  </Show>
                  <text
                    fg={
                      embeddingState().data?.job.state === "error"
                        ? theme.text.feedback.error.base
                        : theme.text.base
                    }
                    wrapMode="word"
                  >
                    {jobLine()}
                  </text>
                </box>
              </Show>
            </box>
          </scrollbox>

          <text fg={theme.text.faint} flexShrink={0}>
            {hint()}
          </text>
        </box>
      )
    }

    const unregisterSlot = context.ui.slot({
      append: "session.panel",
      render: (panel) => (
        <Show
          when={panel.name === TUI_SEARCH_PANEL_NAME}
          fallback={
            <Show when={panel.name === TUI_EMBEDDING_PANEL_NAME}>
              <EmbeddingPanel panel={panel} />
            </Show>
          }
        >
          <SearchPanel panel={panel} />
        </Show>
      ),
    })

    // 自动订阅服务端事件；只处理当前会话的事件，避免把其他会话的搜索串到当前面板。
    const stopEvents = rpc.events.on("searchRequested", (event) => {
      const parsed = parseTuiSearchEvent(event.data)
      if (!parsed) return

      // 与 rpcOptions 保持同一 location 解析：插件上下文缺省时回退默认 location。
      const localDirectory = (context.location ?? context.data.location.default()).directory
      if (localDirectory !== "" && event.location?.directory !== localDirectory) return

      const route = context.ui.router.current()
      if (route.type !== "session" || route.sessionID !== parsed.sessionID) return
      if (!context.data.session.get(parsed.sessionID)) return

      controller.handleEvent(parsed)
      context.ui.panel.open(TUI_SEARCH_PANEL_NAME, { presentation: "panel" })
    })

    // 订阅 `/memory-embedding` 事件：只处理当前 location 且当前会话匹配的事件。
    const stopEmbeddingEvents = rpc.events.on("embeddingRequested", (event) => {
      const parsed = parseTuiEmbeddingEvent(event.data)
      if (!parsed) return

      const localDirectory = (context.location ?? context.data.location.default()).directory
      if (localDirectory !== "" && event.location?.directory !== localDirectory) return

      const route = context.ui.router.current()
      if (route.type !== "session" || route.sessionID !== parsed.sessionID) return
      if (!context.data.session.get(parsed.sessionID)) return

      embeddingController.handleEvent(parsed)
      context.ui.panel.open(TUI_EMBEDDING_PANEL_NAME, { presentation: "panel" })
    })

    // 可选命令面板入口：项目记忆：向量检索设置（不注册本地 slash 命令，服务端命令已负责）。
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "project.memory.embedding.open",
          title: "项目记忆：向量检索设置",
          palette: true,
          bind: false,
          run: () => {
            const route = context.ui.router.current()
            if (route.type === "session" && context.data.session.get(route.sessionID)) {
              embeddingController.handleEvent({ sessionID: route.sessionID, error: "" })
            }
            context.ui.panel.open(TUI_EMBEDDING_PANEL_NAME, { presentation: "panel" })
          },
        },
      ],
    }))

    return () => {
      stopEvents()
      stopEmbeddingEvents()
      unregisterSlot()
      controller.dispose()
      embeddingController.dispose()
    }
  },
})
