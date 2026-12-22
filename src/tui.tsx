/**
 * TUI 插件入口（package.json 的 `./tui` 导出）。
 *
 * 负责自动订阅 `project-memory` RPC 的 `searchRequested` 事件，在事件属于当前会话时
 * 打开 `session.panel` 侧面板。面板内置搜索框与模式/范围选择；空参数命令进入
 * 交互式编辑态，带查询词则直接展示结果。面板只读，不直接访问文件系统，
 * 所有数据都经宿主生成的 OpenCode client 回到服务端。
 */
import { createEffect, createMemo, createSignal, For, on, Show } from "solid-js"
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
        return { mode: "global", priority: 100, enabled: () => props.panel.focused, commands }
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
                语义/混合检索尚未启用，已降级为关键词检索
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

    const unregisterSlot = context.ui.slot({
      append: "session.panel",
      render: (panel) => (
        <Show when={panel.name === TUI_SEARCH_PANEL_NAME}>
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

    return () => {
      stopEvents()
      unregisterSlot()
      controller.dispose()
    }
  },
})
