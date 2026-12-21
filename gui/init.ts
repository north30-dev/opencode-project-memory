// Window half of the project-memory GUI plugin.
// CommonJS entry: the host loads `module.exports = plugin.defineWindow(...)`.
// Data comes exclusively from the server RPC `project-memory` via Server.RpcAsync.

const plugin: PluginLibrary = require("@opencode/plugin")
const ui: UiLibrary = require("@opencode/ui")
const { createController: makeController } = require("./controller.ts")
const { renderMemoryPanel: renderPanelTree } = require("./panel.ts")

const RPC_ID = "project-memory"

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const I18n = ctx.GetService("I18n")
  const Layout = ctx.GetService("Layout")
  const changed = ctx.CreateSignal()
  const queryEditor = ctx.CreateEditor("")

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

  // Left sidebar entry: slot props only carry server/directory, so it opens the
  // panel for the routed session via Layout.OpenPanel. Styled as a native
  // sidebar nav row (icon + label, left aligned, quiet hover fill).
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
