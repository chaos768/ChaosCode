# ChaosCode 独立透明浮层｜Windows 设计与验证原型

**决策：让 Electron 管窗口层级，让工作台继续画菜单。** 每个有内置网页的工作台窗口按需创建一个透明子窗口。它与父窗口内容区等大，但 Windows 只显示浮层覆盖的矩形。网页仍是原来的 WebContentsView，不抓取或转发视频帧。当前目录只做验证，不改正式客户端。

## 原型怎么跑

在仓库根目录准备好项目的 Electron 和构建依赖后，用 PowerShell 执行：

```powershell
& .\.build\electron\ChaosCode.exe .\scripts\overlay-probe\probe.cjs
```

[主进程](./probe.cjs) 在 .build 下建立独立测试目录和用户配置，打开本地画面，自动测试并退出。最新的 overlay-probe-*/result.json 记录结果。不要使用生产客户端启动此脚本。[父窗口脚本](./owner.js) 使用仓库中的 Menu、Action、窗口注册及全局样式复制；[测试页](./owner.html) 用渐变模拟 Background Cover 的 body::before，不需要用户壁纸、网络或账户。

Windows 实测：菜单位于视频范围内，尺寸 164 × 32；750 ms 内视频呈现计数从 4 增至 26。菜单内部样本 Alpha 为 216/255，两个窗口背景的图像声明、宽高、透明度一致。向子窗口发送一次鼠标按下和松开，父窗口收到一次 Action 回调。销毁子窗口后网页仍可见。此结果不是完整客户端验收：未加载实际扩展，未验证物理鼠标穿透、桌面最终合成、DRM、真实多屏或长期性能。

## 窗口与事件

```text
父窗口（持有命令、上下文、配置、焦点历史）
 ├─ 工作台 DOM：普通编辑器和未跨网页的控件
 ├─ WebContentsView：原网页，保持 visible，不切换截图
 └─ 受父窗口约束的透明 BrowserWindow
      └─ 同源 about:blank → 真实 Menu / Hover → 原 ActionRunner
         Windows 可见区 = 菜单 + 子菜单 + 阴影；其余区域不占用输入
```

- **按窗口隔离。** 主窗口和分离编辑器各自持有自己的宿主。用锚点所属窗口路由，不使用全局最后活动窗口。子窗口无边框、不单列任务栏、不全局置顶、不参与工作区恢复。没有可见网页时走原 HTML 路径。
- **只渲染一次。** 在 [ContextMenuService](../../src/vs/workbench/services/contextmenu/electron-browser/contextmenuService.ts) 选择宿主，保留 [ContextMenuHandler](../../src/vs/platform/contextview/browser/contextMenuHandler.ts) 的菜单构造、命令上下文和事件。先在隐藏子窗口完成布局，再一次性设置区域并显示。不要先在父 DOM 挂菜单再搬过去，否则 [OverlayManager](../../src/vs/workbench/contrib/browserView/electron-browser/overlayManager.ts) 可能先隐藏网页。不要全局忽略 Menu 或 Hover 类型。
- **信任边界。** 在 [窗口打开策略](../../src/vs/code/electron-main/app.ts) 与 [辅助窗口管理器](../../src/vs/platform/auxiliaryWindow/electron-main/auxiliaryWindowsMainService.ts) 中区分普通辅助窗口与浮层。正式版需校验已注册工作台的主 frame、一次性创建票据及 owner；不能只信原型的 frameName。拒绝被浏览网页发起的浮层、导航和再次开窗。保留 sandbox、contextIsolation、CSP，禁用 Node，子页不执行扩展脚本。动作闭包留在父渲染器，IPC 不传 HTML 或可执行命令。
- **生命周期。** 空闲 → 准备 → 显示 → 收起 → 空闲。每次打开分配递增序号；样式加载完成、布局和关闭回调只处理当前序号。关闭先隐藏，再释放菜单、监听与焦点；不能用 setShape([]) 隐藏，它会恢复整窗。最后一个网页关闭、父窗口重载或销毁时释放宿主。预热与复用仅在验证进程内存后启用。

## 外观与交互

1. 复用 [辅助窗口的样式同步](../../src/vs/workbench/services/auxiliaryWindow/browser/auxiliaryWindowService.ts)，跟随主题类、CSS 变量、图标字体、动态样式和缩放。复制样式而不是整棵工作台 DOM，显式清空子页根背景。Background Cover 3.7.3 用 body::before 叠壁纸，不等于控件本身有透明度。只在菜单范围内合成该层，菜单底色另用主题色与可调 Alpha。不得调低整个窗口透明度，否则文字也会变淡。扩展过渡用的临时层、混合模式和动态视频壁纸需单独验证。
2. 子窗口与父内容区使用相同原点、尺寸、zoomFactor。DOM 矩形乘工作台缩放得到 Electron DIP，左上向下取整、右下向上取整，不再乘系统 DPI。多级菜单取矩形并集，不取覆盖中间空隙的大包围盒。移动、缩放、跨屏、菜单滚动和子菜单开合时按帧合并更新。尺寸不稳定时先隐藏，避免露出整窗。
3. 纯提示用不可聚焦、鼠标穿透、showInactive；交互菜单可聚焦，键盘导航、快捷键、Esc 和读屏走原组件。父到子的焦点切换不能误触发关闭。监听父工作台和原生网页的外部点击，统一收起；明确首击是否消费，避免误点网页。关闭后只在该窗口组仍活动时恢复焦点，不能抢回已切到其他应用的焦点。命令、取消及 onHide 各自至多触发一次。
4. 菜单和提示共用宿主时菜单优先，打开菜单先关闭普通提示；子菜单在同一文档展开。嵌套可交互提示必须单独验证焦点与鼠标路径，不能一律穿透。

## 接入顺序与退出条件

| 阶段 | 内容 | 必须通过 |
|---|---|---|
| 1 | Windows 实验开关，先接标签、编辑器、资源管理器右键菜单 | 视频连续；样式与实际插件匹配；子菜单、快捷键、点击外部、Esc 正常；无空白抢焦点 |
| 2 | 按钮和标签提示，成功后才停用对应避让 | Alt 实时切换，提示贴近鼠标，视频不切截图；交互提示能选中、复制、点击 |
| 3 | 评估命令面板、通知 | 输入法、读屏、跨窗口、层级和性能验收后再接；模态确认和截图工具保持原有阻塞语义 |

发布前覆盖 100%/125%/150%/200% DPI、混合缩放双屏、最大化/还原、分屏、最小化、Alt+Tab、窗口重载以及连续开关 100 次。记录冷启动与复用延迟、空闲内存、窗口数和监听器数。首次创建失败、样式未就绪或子窗口崩溃时，未执行的菜单回退到现有 Electron 菜单，提示回退到就近避让；已执行操作不得重放。
