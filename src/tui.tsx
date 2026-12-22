/**
 * TUI 插件入口（package.json 的 `./tui` 导出）。
 *
 * 负责自动订阅 `project-memory` RPC 的 `searchRequested` 事件，在事件属于当前会话时
 * 打开 `session.panel` 侧面板并调用服务端 `search` RPC 渲染结果。面板只读，
 * 不直接访问文件系统；所有数据都经宿主生成的 OpenCode client 回到服务端。
 */
import { createEffect, createSignal, For, Show } from "solid-js"
import { Plugin } from "@opencode/plugin/tui"
import type { Context, PanelInput } from "@opencode/plugin/tui/context"
import type { ScrollBoxRenderable } from "@opentui/core"
import { MemoryRpc } from "./rpc.ts"
import {
  createTuiSearchController,
  formatTuiHitTitle,
  formatTuiLines,
  initialTuiSearchState,
  parseTuiSearchEvent,
  TUI_SEARCH_PANEL_NAME,
} from "./tui/state.ts"
import type { TuiSearchController, TuiSearchState } from "./tui/state.ts"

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
      let scrollbox: ScrollBoxRenderable | undefined

      // 面板拥有输入期间生效；回调和快捷键随面板关闭自动移除。
      context.keymap.layer(() => ({
        commands: [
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
            run: () => scrollbox?.scrollBy({ x: 0, y: -6 }),
          },
          {
            id: "project.memory.search.pagedown",
            title: "向下滚动",
            bind: "pagedown",
            run: () => scrollbox?.scrollBy({ x: 0, y: 6 }),
          },
          {
            id: "project.memory.search.retry",
            title: "重试搜索",
            bind: "r",
            run: () => controller.retry(),
          },
          {
            id: "project.memory.search.fullscreen",
            title: "切换全屏",
            bind: "f",
            run: () => props.panel.toggleFullscreen(),
          },
          {
            id: "project.memory.search.close",
            title: "关闭记忆搜索",
            bind: "escape",
            run: () => props.panel.close(),
          },
          {
            id: "project.memory.search.close-q",
            title: "关闭记忆搜索",
            bind: "q",
            run: () => props.panel.close(),
          },
        ],
      }))

      // 选中项变化时把它滚入可视区域；子元素尚未挂载时 scrollChildIntoView 会忽略。
      createEffect(() => {
        const current = state()
        if (current.status !== "ready" || current.hits.length === 0) return
        scrollbox?.scrollChildIntoView(hitElementID(current.sessionID, current.selected), {
          align: "nearest",
        })
      })

      return (
        <box
          flexDirection="column"
          flexGrow={1}
          padding={1}
          gap={1}
          backgroundColor={theme.background.base}
        >
          <box flexDirection="row" justifyContent="space-between" gap={1}>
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
            <text fg={theme.text.muted}>在会话中执行 /memory-search &lt;关键词&gt; 打开搜索</text>
          </Show>

          <Show when={state().status !== "idle"}>
            <text fg={theme.text.muted} wrapMode="word">
              {`查询：${state().query || "（空）"} · 模式 ${state().mode} · 范围 ${state().scope} · 上限 ${state().limit}`}
            </text>
          </Show>

          <Show when={state().status === "loading"}>
            <text fg={theme.text.feedback.info.base}>搜索中…</text>
          </Show>

          <Show when={state().status === "error"}>
            <text fg={theme.text.feedback.error.base} wrapMode="word">
              {state().error.startsWith("搜索失败：")
                ? state().error
                : `搜索失败：${state().error}`}
            </text>
          </Show>

          <Show when={state().status === "ready"}>
            <Show when={state().degraded}>
              <text fg={theme.text.feedback.warning.base} wrapMode="word">
                语义/混合检索尚未启用，已降级为关键词检索
              </text>
            </Show>
            <text fg={theme.text.muted}>
              {state().hits.length === 0 ? "没有匹配结果" : `找到 ${state().hits.length} 条结果`}
            </text>
            <Show when={state().hits.length > 0}>
              <scrollbox
                ref={(element: ScrollBoxRenderable) => {
                  scrollbox = element
                }}
                flexGrow={1}
                scrollY={true}
                focused={true}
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
                          {hit.snippet}
                        </text>
                      </box>
                    )
                  }}
                </For>
              </scrollbox>
            </Show>
          </Show>

          <text fg={theme.text.faint}>↑/↓ 或 k/j 移动 · PgUp/PgDn 滚动 · r 重试 · Esc 关闭</text>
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
