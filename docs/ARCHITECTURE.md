# 架构

## 总览

重写版采用**共享 Web 内核 + 双端薄壳**：几乎全部功能与渲染逻辑都在
`redesign/ui/`（TypeScript）里实现一遍，Windows 与 Android 只是两个轻壳
（窗口/托盘/悬浮窗/系统集成）。业务实现共用，功能入口和生命周期由各壳接线。
Android 主界面承载完整互动，悬浮窗只承载基础互动，约束见 [ANDROID.md](ANDROID.md)。

```
        ┌────────────────────────────────────────────┐
        │             共享前端（ui/src/）              │
        │  platform.ts  ← 平台能力抽象│
        │  pet-app.ts + pet/  渲染循环 / 指针 / 几何 / 弹球 / 穿透 │
        │  pet-model.ts   模型通道                      │
        │  interaction/   抚摸/程序式反应/点击          │
        │  dialogue/behavior/settings                  │
        └───────────────┬──────────────┬──────────────┘
                        │ WebView2     │ 系统 WebView
                  ┌─────▼─────┐  ┌─────▼─────┐
                  │ Tauri/Rust │  │ Kotlin    │
                  │ src-tauri/ │  │ android/  │
                  └───────────┘  └───────────┘
```

## 渲染层（官方 Cubism Web SDK 5-r.5）

- **Framework**（TypeScript）+ **Core** 6.0.1（wasm，内嵌于
  `live2dcubismcore.js`），取自 `third_party/cubism-web-sdk/`。其中 `Framework/src/rendering/cubismrenderer_webgl.ts`
  与 `cubismshader_webgl.ts` 含项目本地补丁：按 Drawable 复用独立 VBO（静态 UV/Index 单次上传、动态顶点走 `bufferSubData`、同帧多 pass 跳过重复上传）、离屏 Quad 静态 VBO 缓存及上下文/模型重建时自动重置，以及 `isShaderLoaded()` 着色器就绪探针（升级上游 SDK 时需保留）。
- Vite 别名 `@framework/*` 指向 `third_party/cubism-web-sdk/Framework/src`。
- WebGL2 画布，30fps 帧率上限（URL 参数 `?fps=N` 可调）；非省电模式下拖动、抚摸、点击反应期间及结束后 400ms
  临时 60fps；省电模式保持 15fps（`LiftPose` 拆分子步且拖动跳过 GPU 回读，保证画面与位置对齐）。弹球模式弹跳期间
  帧间隔设为 0，直连 rAF 对齐屏幕原生刷新率；Windows `preserveDrawingBuffer: true` 消除窗口缩放闪烁（Android 关闭，见 `ANDROID.md`）。
- 帧调度（`PetApp._scheduleFrame`）：帧率上限低于屏幕刷新率时先 `setTimeout` 睡到下一帧前
  6ms，再用 rAF 对齐垂直同步，醒来的首个 vsync 直接渲染。不能只靠 rAF 空转判间隔：144Hz 屏
  每秒会唤醒 144 次而只渲染 30 次，rAF 时间戳又比当前时刻早几毫秒，按它判间隔会再多空转一帧。
- Windows 穿透掩码要把画布读回 CPU：互动中 120ms 采样一次，静置 250ms（拖动与弹球飞行期间跳过回读）；几何变化立即重采，画布与聊天入口矩形由 `ResizeObserver` + 脏标记缓存（桌面稳态每帧零回流），剪影按 LSB-first 位打包 Base64 传输（未变时 0 字节心跳）。
  Rust 光标轮询线程（`hit_mask.rs`，16ms，全隐藏或 `GetCursorPos` 失败时退避至 100ms）缓存窗口句柄、直接调 Win32 `IsWindowVisible`/`GetWindowRect`，
  不走 tauri 的 `is_visible()`/`hwnd()`（每次都要投递到主线程再等结果）；向 `pet` 广播全局光标位置节流到 ~30Hz（32ms，静止每秒补发）。chat 窗掩码改由 `ResizeObserver` 与窗口原生事件驱动（保留 3000ms 兜底轮询），隐藏时暂停。
- 渲染暂停：后台/熄屏时停止渲染循环（`PetApp.setPaused`）。

## 布局与适配（与旧版对齐的两个关键算法）

### 1. 视口适配（包围盒 fit，替代官方 Demo 的 canvas fit）

官方 Demo 的画布适配会把 Aliya 的 1×1 方形画布缩到窗口的 ~44%，
观感与旧版不符（"压扁"）。重写版复刻旧版 `SetupModelMatrix` 的算法：

- 加载后计算默认姿态下可见 drawable 的顶点包围盒 `boundsW/boundsH`（模型坐标）；
  默认透明的网格（情绪符号、替换脸）不计入，否则符号伸出头顶会让人物整体缩小；
- 渲染比例 `s = 视口高 / 渲染余量 / boundsH`，模型原点居中；
- 投影 = 视口像素 → NDC（y 翻转）。
- 结果：角色高度占窗口的 `1/渲染余量`，包围盒内比例不变。

### 2. 动作余量

- **渲染余量 1.39**（`PetApp._renderMarginRatio`）：当前模型与动作的测量依据由
  [ACTIONS.md](ACTIONS.md) 维护，更换模型/动作后需重新测量。
- **窗口余量 1.18**：窗口尺寸 = 675 × scale × 1.18（宽再乘包围盒宽高比），
  与旧版 `ComputeTargetPixelSize` 一致。

## 平台适配层（ui/src/platform.ts）

`platform.ts` 暴露统一系统能力；页面入口根据容器选择导航与布局：

| 能力               | tauri                                  | android                          | web        |
| ------------------ | -------------------------------------- | -------------------------------- | ---------- |
| 窗口/屏幕度量       | `@tauri-apps/api/window`               | `AndroidShell.getMetrics()`      | 不可用     |
| 窗口移动/改尺寸/定位 | `window.setPosition/setSize`（物理px） | `AndroidShell.moveWindowBy/...`  | 不可用     |
| 置顶               | `setAlwaysOnTop`                       | 悬浮窗天然置顶                    | 不可用     |
| 键盘与焦点          | 系统窗口自然聚焦                       | Activity + IME insets；悬浮窗不聚焦 | 浏览器处理 |
| 自启               | Rust `set_auto_start`（注册表）        | `AndroidShell.setAutoStart`      | 不可用     |
| openUrl           | Rust `open_url`                        | `AndroidShell.openUrl`           | `window.open` |
| 设置页→宠页通道     | `settings-changed` 事件                | `notifySettings` / `notifyPetAction` 壳桥转发 | 无 |

Android 桥（Kotlin `ShellBridge`）以 `addJavascriptInterface` 注入
`window.AndroidShell`；约束：窗口坐标/尺寸统一 CSS 像素，壳侧乘 density
换算物理像素。调试可用 `?platform=android` 在任意环境模拟 Android 模式。

## 指针与互动

- Pointer Events 驱动全部互动（桌面鼠标 + 触摸同一套逻辑）。
- **桌面**：右键 = 抚摸（Windows 约定）；左键拖动 = 移动窗口，单击 = 区域互动。
- **触摸端**：单指按头部抚摸区 = 抚摸；其余区域拖动 = 移动窗口（免右键）。
- 关键坑：canvas 必须 `touch-action: none`，否则触摸拖动被浏览器当作
  滚动手势吞掉（指针事件变 pointercancel）。

## Windows 辅助窗口

- `chat`、`settings`、`records`、`update`、`pendant` 都在 `tauri.conf.json` 随进程隐藏预创建；Windows
  命令线程不动态 `build()` 第二个 WebView2，避免已确认的死锁。
- **隐藏窗口分层内存治理（`memory.rs`）**：`chat` / `settings` 隐藏时仅切 `SetMemoryUsageTargetLevel(LOW)` 保留零延迟打开与会话配置 iframe 保活；`records` / `update` / `pendant` 隐藏时关闭可见合成并 `TrySuspend`（不混用内存目标 API），显示前按代次守卫先 `Resume()` 后 `SetIsVisible(true)`（非 UI 线程同步等待落定），并在隐藏/启动落定后修剪主进程冷工作集。
- `settings` 与 `records` 使用正常原生窗口，可移动、可调整大小；关闭请求被壳拦截
  为隐藏，下次打开保留页面实例。`settings`、`records` 与非强制 `update` 经 `window_anim.rs`
  （`show_window_animated` / `hide_window`）在隐藏预创建态保留 `WS_EX_LAYERED` 实现原生
  DWM 淡入淡出与轻度位移过渡，并配置 `#141312` 窗口底色避免初开闪白；`chat` 仍是透明、无边框、关闭系统 DWM 过渡并锁定跟随 pet 的伴侣窗（`chat_window.rs`）。
- `records` 单独承载服务器时间线与托管配置的消息定位，避免长列表改变聊天伴侣窗
  的几何和点击穿透契约。
- `update`（420×520）承载更新提示：pet 窗口透明穿透不能画 UI，检查结果经 Rust
  `show_update` 转交（事件 + 暂存兜底）。非强制时关闭即隐藏；强制更新关闭 =
  退出应用（`mandatory` 标记由壳保存，见 `main.rs` `UpdateWindowState`）。
- **游戏模式与弹球模式全局快捷键（`hotkey.rs` / `tray.rs`）**：`GAME_MODE` 开启时强制桌宠窗口穿透并收起 `chat`（释放键盘焦点）；`pinballMode` 开启后拖动甩出桌宠按重力碰撞弹跳。二者共由同一快捷键线程注册（`RegisterHotKey`，默认分别为 `Ctrl+Alt+G` 与 `Ctrl+Alt+B`），设置页可自定义并通过 `sync_mode_hotkeys` 成对防冲突同步，托盘菜单实时展示当前组合与勾选状态。

## 鼠标吊坠（仅 Windows）

缩小的 Aliya 用绳子挂在鼠标指针上，与主桌宠同时存在；默认关闭，设置页「鼠标吊坠」
开关、大小（40%–200%）、连接线长度（20–600 px）实时生效。

- `pendant` 窗口随进程隐藏预创建（`pendant.html` → `src/pendant.ts`），透明置顶，
  `setup` 里设为永久鼠标穿透，不参与点击命中、互动和聊天；截图时与 `pet`/`chat` 一同排除。
  默认关闭时页面不加载模型，首次开启才加载。
- Rust 光标轮询线程（`follow_pendant`，与穿透判定共用 16ms 循环）让窗口铺满光标所在显示器，
  只在换屏时移窗；经 `pendant-cursor` 事件推送光标「尾部」（光标位图最下一行可见像素，按光标句柄缓存）
  与窗口原点，页面按屏幕坐标自己绘制，避免逐帧移窗与重绘不同步造成的抖动。
- 物理在 `pendant-physics.ts`：质点挂在绳端，重力 + 随速度增大的空气阻力，绳子只拉不推，
  朝向角弹簧在绳子松弛时几乎自由旋转；绳子外观是只用于绘制的 Verlet 链。惯性力再作为
  Cubism 物理的风力（`PetModel.setPhysicsWind`）传给头发与裙摆。绳子系在离人物中心最近的一个网格顶点上、画在人物下层（被身体挡住的一段不显示），人物绕该点摆动。
- 设置经 `settings-changed` 事件从设置窗口直达 `pendant` 窗口（`capabilities/pendant.json` 仅授权显隐自身与监听事件）。

## 应用内更新（ui/src/update/）

- 启动检查：模型就绪后延迟 3s 静默请求发布服务 `/api/check`（base 列表唯一来源
  `ui/src/update/config.ts`，按序回退）；失败/无更新不打扰。展示分叉：Windows 唤起
  `update` 窗口（updater 插件下载 + 验签 + NSIS passive 安装），Android 仅在主界面
  （非悬浮窗）弹页内 `<dialog>` 模态、按钮打开 APK 下载链接。
- 抑制策略：非强制提示支持「稍后」（本次启动）与「跳过此版本」（localStorage
  `aliya_pet_update_skip`）；强制更新（`mandatory`，服务端由 CHANGELOG 的
  `min-version` 注释推导）只能更新或退出。发布/签名/接口契约见 [RELEASE.md](RELEASE.md)。

## 设置同步

- 存储：localStorage（`aliya_pet_settings_v1`），同一 Android App 的多个
  WebView 共享 → `posX/posY`（CSS px）、scale、镜像、贴边、省电等。
- Windows 跨窗口同步：设置窗口 → pet 走 `settings-changed`，托盘 → pet 走
  `tray-action`，pet 广播回设置窗口（`pet-state` 状态同理）。Android 设置页
  与桌宠页是两个 WebView：设置经壳桥 `notifySettings` 实时转发，动作试放/
  表情/状态经 `notifyPetAction` 转发到 `window.__pet.onShellAction`；状态
  高亮由 pet 写共享 localStorage、设置页回前台刷新。

## 双端差异（壳层职责）

| 能力            | Windows（Tauri）                            | Android（Kotlin）                    |
| --------------- | ------------------------------------------- | ------------------------------------ |
| 窗口形态        | 透明无边框置顶小窗（512×768 基准）            | App 内全屏 / TYPE_APPLICATION_OVERLAY |
| 菜单            | 系统托盘；左右键均展开菜单，显隐由菜单项控制     | 右上角 ⋮ 菜单 + 通知按钮               |
| 悬浮窗触发      | 常驻小窗                                     | 退后台自动转悬浮窗（可关）             |
| 聊天            | `chat` 跟随 pet；`records` 为独立窗          | 主界面 ChatView + 记录/设置页面栈；悬浮无聊天 |
| 后台行为        | 常驻渲染                                     | 前台服务 + 通知；熄屏暂停              |
| 自启            | 注册表 Run 键                                | BootReceiver (+ 悬浮窗权限门槛)        |
| 单实例          | 会话级命名事件，后启动的进程唤醒首个实例显示桌宠后退出（`platform.rs` `acquire_single_instance`） | 主 Activity `singleTask` |
