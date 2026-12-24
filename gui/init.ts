// project-memory GUI 插件的窗口侧入口。
// 宿主以 CommonJS 加载 `module.exports = plugin.defineWindow(...)`；
// 所有数据都只通过 Server.RpcAsync 调用服务端 RPC `project-memory` 获取，
// 禁止使用 Workspace/App 文件 API（远程 GUI 只能访问来源 server）。

const plugin: PluginLibrary = require("@opencode/plugin")
const ui: UiLibrary = require("@opencode/ui")
const { createController: makeController } = require("./controller.ts")
const { renderMemoryPanel: renderPanelTree } = require("./panel.ts")
const { parseSearchEvent: parseGuiSearchEvent } = require("./state.ts")
const { createEmbeddingController: makeEmbeddingController } = require("./embedding-controller.ts")
const {
  createProjectIndexController: makeProjectIndexController,
} = require("./project-index-controller.ts")
const { renderEmbeddingSettings: renderSettingsTree } = require("./embedding-panel.ts")
const { parseEmbeddingEvent: parseGuiEmbeddingEvent } = require("./embedding-state.ts")

const RPC_ID = "project-memory"

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const I18n = ctx.GetService("I18n")
  const Layout = ctx.GetService("Layout")
  const Sessions = ctx.GetService("Sessions")
  const App = ctx.GetService("App")
  const Dialog = ctx.GetService("Dialog")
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

  // 向量检索设置表单的受控编辑器；apiKey 使用密码式输入且永不回显。
  const embeddingEditors: GuiEmbeddingEditors = {
    baseURL: ctx.CreateEditor(""),
    model: ctx.CreateEditor(""),
    apiKey: ctx.CreateEditor(""),
    apiKeyEnv: ctx.CreateEditor(""),
    batchSize: ctx.CreateEditor("32"),
    timeoutMs: ctx.CreateEditor("30000"),
    maxRetries: ctx.CreateEditor("1"),
    queryPrefix: ctx.CreateEditor(""),
    passagePrefix: ctx.CreateEditor(""),
    minScore: ctx.CreateEditor("0.2"),
  }
  const embeddingEditorConnections = Object.values(embeddingEditors).map((editor) =>
    editor.Changed.Connect(() => {
      embeddingController.markFormEdited()
      changed.Fire()
    }),
  )
  void embeddingEditorConnections

  function embeddingEditorsVersion(): string {
    return Object.values(embeddingEditors)
      .map((editor) => editor.Version())
      .join(":")
  }

  // 最近一次与记忆面板/事件相关的会话目标；设置页需要 sessionID 才能定位项目索引。
  let preferredEmbeddingTarget: GuiEmbeddingTarget | undefined

  function resolveEmbeddingTarget(): GuiEmbeddingTarget | undefined {
    if (preferredEmbeddingTarget && preferredEmbeddingTarget.sessionID !== "") {
      return preferredEmbeddingTarget
    }
    const route = App.Route()
    if (route.sessionId) {
      return {
        sessionID: route.sessionId,
        ...(route.directory ? { directory: route.directory } : {}),
      }
    }
    const routed = Sessions.Routed()
    if (routed) return { sessionID: routed.id, directory: routed.directory }
    const open = Sessions.Open()[0]
    if (open) return { sessionID: open.id, directory: open.directory }
    const first = Sessions.List()[0]
    if (first) return { sessionID: first.id, directory: first.directory }
    // 在设置页直接打开（尚无任何已打开会话）时仍允许读取全局配置；
    // 服务端会按 location/canonical 兜底解析项目路径。
    if (route.directory) {
      return { sessionID: "__embedding_settings__", directory: route.directory }
    }
    return { sessionID: "__embedding_settings__" }
  }

  async function confirmAction(
    message: string,
    title?: string,
    confirmLabel?: string,
  ): Promise<boolean> {
    try {
      return await Dialog.ConfirmAsync({
        title: title ?? I18n.T("embedding.confirmFullTitle"),
        body: message,
        confirmLabel: confirmLabel ?? I18n.T("embedding.confirmFullConfirm"),
      })
    } catch {
      return false
    }
  }

  const embeddingDeps: GuiEmbeddingControllerDeps = {
    i18n: I18n,
    editors: embeddingEditors,
    rpc: (method, input, options) => Server.RpcAsync(RPC_ID, method, input, options),
    spawn: (run) => {
      task.spawn(run)
    },
    fire: () => changed.Fire(),
    getTarget: resolveEmbeddingTarget,
    confirm: confirmAction,
  }
  const embeddingController: GuiEmbeddingController = makeEmbeddingController(embeddingDeps)

  // 项目索引控制器只绑定当前会话所属项目，不读取全局设置页表单。
  const projectIndexDeps: GuiProjectIndexControllerDeps = {
    i18n: I18n,
    rpc: (method, input, options) => Server.RpcAsync(RPC_ID, method, input, options),
    spawn: (run) => {
      task.spawn(run)
    },
    fire: () => changed.Fire(),
    confirm: confirmAction,
  }
  const projectIndexController: GuiProjectIndexController =
    makeProjectIndexController(projectIndexDeps)

  const panelActions: GuiPanelActions = Object.assign({}, controller.actions, {
    openEmbeddingSettings: () => {
      embeddingController.actions.refresh()
      Layout.OpenSettings("embedding")
    },
  })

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

  // 订阅 `/memory-embedding` 桥接事件：打开设置页并刷新状态；错误事件只展示错误。
  Server.OnEvent("rpc.project-memory.embeddingRequested").Connect((event) => {
    const request = parseGuiEmbeddingEvent(event.data)
    if (!request) return
    preferredEmbeddingTarget = {
      sessionID: request.sessionID,
      ...(typeof event.directory === "string" && event.directory !== ""
        ? { directory: event.directory }
        : {}),
    }
    embeddingController.onTargetChanged()
    if (request.error !== "") embeddingController.actions.reportError(request.error)
    embeddingController.actions.refresh()
    Layout.OpenSettings("embedding")
  })

  // 路由变化：记录当前会话目标；离开设置页时停止任务轮询；进入设置页时刷新状态。
  App.RouteChanged.Connect((route) => {
    if (route.kind === "session" && route.sessionId) {
      preferredEmbeddingTarget = {
        sessionID: route.sessionId,
        ...(route.directory ? { directory: route.directory } : {}),
      }
      embeddingController.onTargetChanged()
    }
    if (route.kind === "settings" && route.settingsPage === "embedding") {
      embeddingController.actions.loadIfNeeded()
      embeddingController.actions.refresh()
    } else {
      embeddingController.stopPolling()
    }
    if (route.kind !== "session") projectIndexController.stopPolling()
  })
  ctx.Disposing.Connect(() => {
    embeddingController.dispose()
    projectIndexController.dispose()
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

  // 命令面板入口：打开全局向量检索设置页（服务端 `/memory-embedding` 只负责事件桥接）。
  ctx.AddCommand({
    id: "embedding-settings",
    title: I18n.T("embedding.commandTitle"),
    description: I18n.T("embedding.settingsDescription"),
    run: () => {
      embeddingController.actions.refresh()
      Layout.OpenSettings("embedding")
    },
  })

  // 原生 Settings 页：仅全局向量检索配置、测试连接与全局配置状态。
  ctx.AddSettingsPage({
    id: "embedding",
    title: I18n.T("embedding.settingsTitle"),
    description: I18n.T("embedding.settingsDescription"),
    icon: "brain",
    entries: [
      {
        id: "embedding-base-url",
        title: "baseURL",
        description: I18n.T("embedding.settingsDescription"),
      },
      {
        id: "embedding-model",
        title: "model",
        description: I18n.T("embedding.settingsDescription"),
      },
      {
        id: "embedding-api-key",
        title: "apiKey",
        description: I18n.T("embedding.apiKeyHint"),
      },
      {
        id: "embedding-status",
        title: I18n.T("embedding.statusSection"),
        description: I18n.T("embedding.settingsDescription"),
      },
    ],
    render: (view) => {
      // 避免在渲染过程中同步 Fire 导致宿主重绘/焦点异常：首帧后异步触发加载。
      if (embeddingController.getState().status === "idle") {
        task.spawn(async () => {
          embeddingController.actions.loadIfNeeded()
        })
      }
      return view.Memo(
        "project-memory-embedding-settings",
        `${I18n.Locale().id}:${changed.Version()}:${embeddingEditorsVersion()}`,
        () =>
          renderSettingsTree(
            ui,
            view,
            embeddingController.getState(),
            embeddingController.actions,
            I18n,
            embeddingEditors,
          ),
      )
    },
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
      if (props.sessionId) {
        preferredEmbeddingTarget = {
          sessionID: props.sessionId,
          ...(props.directory ? { directory: props.directory } : {}),
        }
        embeddingController.onTargetChanged()
      }
      controller.render(props.sessionId, props.directory)
      projectIndexController.render(props.sessionId, props.directory)
      return view.Memo(
        "project-memory",
        `${props.sessionId}:${I18n.Locale().id}:${changed.Version()}:${queryEditor.Version()}`,
        () =>
          renderPanelTree(
            ui,
            view,
            props,
            controller.getState(),
            panelActions,
            I18n,
            projectIndexController.getState(),
            projectIndexController.actions,
            projectIndexController.getSummary(),
          ),
      )
    },
    onFocus: (props) => {
      controller.focus(props.sessionId, props.directory)
      projectIndexController.focus(props.sessionId, props.directory)
    },
  })
})
