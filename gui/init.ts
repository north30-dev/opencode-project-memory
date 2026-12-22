// project-memory GUI 插件的窗口侧入口。
// 宿主以 CommonJS 加载 `module.exports = plugin.defineWindow(...)`；
// 所有数据都只通过 Server.RpcAsync 调用服务端 RPC `project-memory` 获取，
// 禁止使用 Workspace/App 文件 API（远程 GUI 只能访问来源 server）。

const plugin: PluginLibrary = require("@opencode/plugin")
const ui: UiLibrary = require("@opencode/ui")
const { createController: makeController } = require("./controller.ts")
const { renderMemoryPanel: renderPanelTree } = require("./panel.ts")
const { parseSearchEvent: parseGuiSearchEvent } = require("./state.ts")

const RPC_ID = "project-memory"

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const I18n = ctx.GetService("I18n")
  const Layout = ctx.GetService("Layout")
  // changed 信号驱动面板重渲染；queryEditor 是搜索输入框的受控编辑器。
  const changed = ctx.CreateSignal()
  const queryEditor = ctx.CreateEditor("")

  // 控制器不直接依赖宿主全局对象，所有副作用通过 deps 注入，便于单元测试。
  const deps: GuiControllerDeps = {
    queryEditor,
    i18n: I18n,
    rpc: (method, input, options) => Server.RpcAsync(RPC_ID, method, input, options),
    spawn: (run) => {
      task.spawn(run)
    },
    fire: () => changed.Fire(),
  }
  const controller: GuiController = makeController(deps)

  queryEditor.Changed.Connect(() => changed.Fire())
  queryEditor.Submitted.Connect(() => controller.actions.search())

  // 订阅服务端 `/memory-search` 桥接事件：预设查询/参数或展示错误，并打开对应会话的面板。
  // OnEvent 默认只接收当前活动 server 的事件，连接随窗口半区停止自动断开。
  Server.OnEvent("rpc.project-memory.searchRequested").Connect((event) => {
    const request = parseGuiSearchEvent(event.data)
    if (!request) return
    const directory = typeof event.directory === "string" ? event.directory : undefined
    controller.actions.searchRequested(request, directory)
    Layout.OpenPanel("main", { sessionId: request.sessionID })
  })

  // 左侧边栏入口：sidebar.section 槽位只提供 server/directory，
  // 因此通过 Layout.OpenPanel 打开当前路由会话的面板；样式仿原生导航行（图标 + 文案）。
  ctx.AddSlot({
    id: "sidebar",
    at: "sidebar.section",
    order: 10,
    render: (view) =>
      ui.box({ w: "full", px: 8, py: 2 }, [
        ui.row(
          {
            w: "full",
            h: 32,
            px: 8,
            gap: 10,
            align: "center",
            radius: 6,
            role: "button",
            focusable: true,
            cursor: "pointer",
            hover: "surface-hover",
            press: "surface-press",
            onPress: view.Handler(() => Layout.OpenPanel("main")),
          },
          [
            ui.icon("brain", { size: 16, color: "icon-weak" }),
            ui.text(I18n.T("open"), { size: 13, color: "text-base" }),
          ],
        ),
      ]),
  })

  // 命令面板入口：插件内 id 为 open，完整 id 为 project-memory.open。
  ctx.AddCommand({
    id: "open",
    title: I18n.T("command.open"),
    description: I18n.T("title"),
    run: () => Layout.OpenPanel("main"),
  })

  // 不加 AddTitlebarItem：Side-Tabs 布局下它会被宿主放到左侧边栏底部，出现一个额外的 pill 按钮。
  ctx.AddPanel({
    id: "main",
    title: I18n.T("title"),
    description: I18n.T("open"),
    icon: "brain",
    width: 420,
    mobile: { title: I18n.T("title"), order: 100, kind: "drawer", icon: "brain" },
    render: (view, props) => {
      // 渲染前同步会话与数据加载状态；Memo 的 key 汇总所有影响视图的版本号。
      controller.render(props.sessionId, props.directory)
      return view.Memo(
        "project-memory",
        `${props.sessionId}:${I18n.Locale().id}:${changed.Version()}:${queryEditor.Version()}`,
        () => renderPanelTree(ui, view, props, controller.getState(), controller.actions, I18n),
      )
    },
    onFocus: (props) => {
      controller.focus(props.sessionId, props.directory)
    },
  })
})
