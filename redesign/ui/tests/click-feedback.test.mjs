import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
const EMBED={isEmbed:false,assetUrl:p=>'/'+String(p).replace(/^\/+/,''),postToHost(){}};
import ts from 'typescript';
import { reactionHost, reactionStub } from './reaction-stub.mjs';

function load(name, imports = {}, globals = {}) {
  const code = ts.transpileModule(readFileSync(new URL(`../src/${name}.ts`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(code, { exports, require: id => imports[id] ?? (['./embed', '../embed'].includes(id) ? EMBED : id.startsWith('./pet/') ? load(id.slice(2), imports, globals) : name.startsWith('pet/') && id.startsWith('./') ? load(`pet/${id.slice(2)}`, imports, globals) : {}), console,
    setTimeout, clearTimeout, performance, ...globals });
  return exports;
}

function harness({ platform = 'browser', touchDevice = false, invoke = async () => {} } = {}) {
  let now = 0, area = 'body', speaking = false;
  const globals = { performance: { now: () => now } };
  const recognizer = load('interaction/petting-recognizer', {}, globals);
  const procedural = load('interaction/procedural', {}, globals);
  const petting = load('interaction/petting-controller', { './petting-recognizer': recognizer }, globals);
  const { InteractionService } = load('interaction/interaction', {
    './petting-controller': petting, './procedural': procedural,
  }, globals);
  const writes = {}, trace = [], lines = [], captures = [], masks = [], androidMasks = [], shellCalls = [], displayCalls = [], actions = [], expressions = [];
  const target = {
    getInteractionParamInfo: () => ({ angleXMin: -30, angleXMax: 30, angleYMin: -30, angleYMax: 30,
      angleZMin: -30, angleZMax: 30, bodyXMin: -10, bodyXMax: 10,
      eyeLMin: 0, eyeLMax: 1, eyeRMin: 0, eyeRMax: 1, hasEyes: true }),
    setInteractionOffsets(...v) { writes.offsets = v; trace.push(['offsets', ...v]); },
    setBodyTilt(...v) { writes.tilt = v; trace.push(['tilt', ...v]); },
    setEyeOverride(...v) { writes.eyes = v; trace.push(['eyes', ...v]); },
    setPettingLookAtReduction(v) { writes.reduced = v; },
    setEarInteraction(...v) { writes.ears = v; }, setFaceCheek(...v) { writes.cheek = v; },
  };
  const hitAreas = { hitAreaAt: () => area, isInHeadPetZone: () => area === 'head' };
  let app = null;
  const service = new InteractionService({ hitAreas, getTarget: () => target, reactions: reactionStub(),
    host: reactionHost({ actions, expressions,
      canSpeak: urgent => urgent ? app._canForceReactionSpeech() : (!app._chatHoldsSpeech() && app._coordination.canSpeak('interaction')),
      speak: (line, opts) => app._speak(line, 'interaction', opts?.urgent) }),
    pettingHost: { isDialogueActive: () => speaking } });
  const canvasEvents = {}, windowEvents = {};
  const window = { innerWidth: 800, innerHeight: 800, addEventListener: (name, fn) => { windowEvents[name] = fn; } };
  const { PetApp } = load('pet-app', { './settings': load('settings'), '@tauri-apps/api/core': { invoke },
    './platform': { platform, isTouchDevice: touchDevice,
    androidShell: () => ({ setInteracting: value => shellCalls.push(value),
      setPetDisplay: (opacity, full) => displayCalls.push({ opacity, full }),
      setHitMask: (cols, rows, data) => androidMasks.push({ cols, rows, data }) }) } }, { ...globals, window });
  const { InteractionCoordinator } = load('interaction/coordination', {}, globals);
  app = Object.create(PetApp.prototype);
  Object.assign(app, {
    _canvas: { width: 800, style: {}, addEventListener: (name, fn) => { canvasEvents[name] = fn; },
      setPointerCapture: id => captures.push(id), hasPointerCapture: id => captures.includes(id),
      releasePointerCapture: id => captures.splice(captures.indexOf(id), 1),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 800 }) },
    _interaction: service, _hitAreas: hitAreas,
    _coordination: new InteractionCoordinator(() => ({ interacting: service.isBusy, speaking, paused: false }), () => now),
    _behavior: { updateLookTarget() {}, clearLookTarget() {}, isDragging: false },
    _remoteChat: { open: false }, _chatView: { isOpen: false, pointerActive: false },
    _bubble: { play: r => lines.push(r.pages[0].text), cancel: () => assert.fail('点击不能取消现有气泡') },
    _activePointerId: null, _leftDown: false, _touchPetting: false, _touchTapCandidate: false,
    _dragCandidate: false, _dragging: false, _wrapWindow: false, _scaleFactor: 1,
    _winPhysX: 0, _winPhysY: 0, _hitMaskData: new Uint8Array(96 * 96).fill(1), _hitMaskRows: 96,
    _hitMaskInteracting: false, _hitMaskLastMs: 0, _hitMaskSentMs: 0,
    _hitMaskSend: args => masks.push(args), _settings: { mirror: false },
    _syncWindowMetrics() {}, _cancelSnapAnimation() {}, _moveWindowBy() {}, _onDragFinished() {},
  });
  app._wirePointerEvents();
  const event = (overrides = {}) => ({ pointerId: 1, pointerType: 'mouse', isPrimary: true,
    button: 0, buttons: 1, clientX: 400, clientY: 200, screenX: 400, screenY: 200, ...overrides });
  const ctx = (x = 400, secondary = true) => ({ normX: .5, normY: .2, pxX: x, pxY: 200,
    dtSeconds: 1 / 60, leftPressed: !secondary, isSecondary: secondary });
  const advance = ms => { now += ms; service.tick(ms); };
  return { app, service, writes, trace, lines, captures, masks, androidMasks, shellCalls, displayCalls, actions, expressions, canvasEvents, windowEvents, event, ctx, advance,
    area: value => { area = value; }, speaking: value => { speaking = value; }, setTime: value => { now = value; },
    click(overrides = {}) { canvasEvents.pointerdown(event(overrides)); canvasEvents.pointerup(event({ ...overrides, buttons: 0 })); },
    stroke() { for (let i = 1; i <= 90; i++) { now += 1000 / 60;
      service.onPointerMove(ctx(400 + 40 * Math.sin(i / 60 * Math.PI * 2))); service.tick(1000 / 60); } },
  };
}

test('八连点后的冷却仍有低幅反馈，耳朵共享限频且不续台词或高强度动作', () => {
  for (const area of ['body', 'head', 'hand', 'tablet', 'ear_left', 'ear_right']) {
    const h = harness(); h.area('body');
    for (let i = 0; i < 8; i++) { h.click(); h.advance(100); }
    assert.equal(h.service.clickSequence.isInCooldown, true);
    for (let i = 0; i < 40; i++) h.advance(16); // 按帧推进至中性。
    const lines = h.lines.length, actions = h.actions.length;
    const apply = h.service.procedural.apply.bind(h.service.procedural); let starts = 0;
    h.service.procedural.apply = reaction => { starts++; return apply(reaction); };
    h.area(area); h.click(); h.advance(140);
    assert.equal(starts, 1); assert.ok(Math.abs(h.writes.offsets[1]) > .5);
    assert.ok(Math.abs(h.writes.offsets[1]) <= 1.05 + 1e-6, '仅低幅度点头');
    h.click(); assert.equal(starts, 1, '240ms内不重启反馈');
    h.advance(100); h.click(); assert.equal(starts, 2, '限频结束即可打断续接');
    for (let i = 0; i < 10; i++) { h.advance(100); h.click(); }
    assert.equal(h.lines.length, lines); assert.equal(h.actions.length, actions);
    for (let i = 0; i < 40; i++) h.advance(16);
    assert.deepEqual(h.writes.offsets, [0, 0, 0, 0]);
    h.advance(1000); h.area('body'); h.click();
    assert.equal(h.service.clickSequence.isInCooldown, false, '持续点击不延长全局冷却');
    assert.equal(h.lines.length, lines + 1, '冷却后重新允许正常台词');
  }
});

for (const ending of ['cancel', 'onModelReloaded', 'onWindowClosed']) test(`冷却反馈经${ending}释放且重置限频`, () => {
  const h = harness();
  for (let i = 0; i < 8; i++) { h.click(); h.advance(100); }
  h.advance(600); h.click(); h.advance(60);
  h.service[ending](); for (let i = 0; i < 100; i++) h.advance(16);
  assert.deepEqual(h.writes.offsets, [0, 0, 0, 0]);
  assert.equal(h.service.procedural.isPlaying, false);
  assert.equal(h.service._basicClickUntilMs, 0);
});

for (const chat of ['local', 'remote']) test(`${chat}聊天打开时身体、手部、平板和未命名可见区仍有视觉反馈`, () => {
  for (const area of ['body', 'hand', 'tablet', null]) {
    const h = harness(); h.area(area);
    // 内嵌聊天显示面板（回复/连接）时台词让位；只有输入框时照常说话（安卓主界面常态）。
    if (chat === 'local') Object.assign(h.app._chatView, { isOpen: true, panelVisible: true }); else h.app._remoteChat.open = true;
    h.click(); h.advance(100);
    assert.equal(h.service.procedural.isPlaying, true, `${area}必须独立于台词产生反应`);
    assert.ok(h.writes.offsets.some(v => Math.abs(v) > .1), `${area}存在可见偏移`);
    assert.deepEqual(h.lines, []);
  }
});

test('气泡播放或协调器拒绝台词时，普通点击仍响应且不重启台词', () => {
  for (const blocked of ['speaking', 'coordinator']) for (const area of ['head', 'face', 'body', 'hand', 'tablet', 'ear_left']) {
    const h = harness(); h.area(area);
    if (blocked === 'speaking') h.speaking(true); else h.app._coordination.canSpeak = () => false;
    h.click(); h.advance(100);
    assert.equal(h.service.procedural.isPlaying, true);
    assert.ok(h.writes.offsets.some(v => Math.abs(v) > .01) || h.writes.cheek?.[1] > 0 || h.writes.eyes?.[0]);
    assert.deepEqual(h.lines, []);
  }
});

test('finishing立即接受新点击：无清零帧、单写入者、连续恢复头部并按表情释放眼覆盖', () => {
  for (const area of ['head', 'face', 'body', 'ear_left', 'ear_right']) {
    const h = harness(); h.area('head'); h.service.onPointerDown(h.ctx()); h.stroke();
    assert.equal(h.service.petting.state, 'petting');
    h.service.onPointerUp(h.ctx()); assert.equal(h.service.petting.state, 'finishing');
    const offsets = [...h.writes.offsets];
    h.area(area); h.trace.length = 0;
    h.service.onPointerDown(h.ctx(400, false)); h.service.onPointerUp(h.ctx(400, false));
    h.service.onClick(h.ctx(400, false), false);
    assert.equal(h.service.procedural.isPlaying, true, area);
    assert.equal(h.service.petting.state, 'inactive');
    assert.equal(h.trace.length, 0, '交接时不能重置覆盖参数');
    h.service.tick(0);
    assert.deepEqual(h.writes.offsets, offsets);
    assert.equal(h.writes.eyes[0], ['ear_left', 'ear_right'].includes(area));
    let previous = [...h.writes.offsets];
    for (let i = 0; i < 190; i++) {
      h.trace.length = 0; h.advance(16);
      assert.ok(h.trace.filter(w => w[0] === 'offsets').length <= 1, '一帧仅一个通道所有者');
      h.writes.offsets.forEach((v, j) => assert.ok(Math.abs(v - previous[j]) < 1.5, `${area}头部不能跳变`));
      previous = [...h.writes.offsets];
    }
    assert.equal(h.service.isBusy, false); assert.deepEqual(h.writes.offsets, [0, 0, 0, 0]);
    assert.equal(h.writes.eyes[0], false); assert.equal(h.writes.reduced, false);
    assert.deepEqual(h.writes.ears, [false, 0, 0]); assert.deepEqual(h.writes.cheek, [false, 0]);
  }
});

test('接管过程中再次点击从可见姿态续接，取消短反应也完整释放恢复通道', () => {
  for (const cancel of [false, true]) {
    const h = harness(); h.area('head'); h.service.onPointerDown(h.ctx()); h.stroke();
    h.service.onPointerUp(h.ctx()); h.area('body'); h.service.onClick(h.ctx(400, false), false);
    h.advance(80);
    const visible = [...h.writes.offsets], eyes = [...h.writes.eyes];
    if (cancel) h.service.cancel();
    else { h.area('face'); h.service.onClick(h.ctx(400, false), false); }
    h.service.tick(0);
    assert.deepEqual(h.writes.offsets, visible, '重复接管不回到初始抚摸姿态');
    assert.deepEqual(h.writes.eyes.slice(0, 3), eyes.slice(0, 3));
    for (let i = 0; i < 190; i++) h.advance(16);
    assert.equal(h.service.isBusy, false); assert.deepEqual(h.writes.offsets, [0, 0, 0, 0]);
    assert.equal(h.writes.eyes[0], false);
  }
});

test('Android头部触摸保留抚摸仲裁，结束与取消成对解锁且不触发窗口拖动', () => {
  for (const ending of ['pointerup', 'pointercancel', 'lostpointercapture', 'blur']) {
    const h = harness({ platform: 'android' }); h.app._wrapWindow = true; h.area('head');
    h.canvasEvents.pointerdown(h.event({ pointerType: 'touch' }));
    assert.equal(h.service.petting.state, 'pressed'); assert.deepEqual(h.shellCalls, [true]);
    h.canvasEvents.pointermove(h.event({ pointerType: 'touch', clientX: 420, screenX: 420 }));
    assert.equal(h.app._dragging, false);
    if (ending === 'blur') h.windowEvents.blur();
    else h.canvasEvents[ending](h.event({ pointerType: 'touch', buttons: 0 }));
    assert.deepEqual(h.shellCalls, [true, false]); assert.equal(h.app._activePointerId, null);
    assert.equal(h.app._touchPetting, false); assert.equal(h.app._dragCandidate, false);
  }
});

test('带触屏设备的鼠标左键仍可点击和拖动，只有touch头部走抚摸候选', () => {
  const h = harness({ touchDevice: true }); h.area('head');
  h.canvasEvents.pointerdown(h.event());
  assert.equal(h.app._touchPetting, false); assert.equal(h.service.petting.state, 'inactive');
  assert.equal(h.app._dragCandidate, true);
  h.canvasEvents.pointerup(h.event({ buttons: 0 })); h.advance(100);
  assert.equal(h.service.procedural.isPlaying, true);
  h.canvasEvents.pointerdown(h.event()); h.canvasEvents.pointermove(h.event({ clientX: 410, screenX: 410 }));
  assert.equal(h.app._dragging, true); h.canvasEvents.pointerup(h.event({ buttons: 0 }));
  const t = harness({ touchDevice: true }); t.area('head'); t.click({ pointerType: 'touch' }); t.advance(100);
  assert.equal(t.service.procedural.isPlaying, true, '触摸轻点也必须有视觉反应');
  assert.equal(t.service.petting.dailyState.headPettingCountToday, 0);
});

test('Windows透明命中与指针交接立即锁定右键，up/cancel/失焦后恢复按像素穿透', () => {
  for (const ending of ['pointerup', 'pointercancel', 'lostpointercapture', 'blur']) {
    const h = harness({ platform: 'tauri' }); h.area('head');
    h.canvasEvents.pointerdown(h.event({ button: 2, buttons: 2 }));
    assert.equal(h.masks.at(-1)?.interacting, true, `${ending}: 不能等待下一渲染帧`);
    for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      h.canvasEvents[event](h.event({ pointerId: 2, button: 2, buttons: 0 }));
      assert.equal(h.app._activePointerId, 1, '无关指针不能解除当前手势');
      assert.equal(h.masks.at(-1).interacting, true);
    }
    h.app._hitMaskData.fill(0);
    h.canvasEvents.pointermove(h.event({ button: -1, buttons: 2, clientX: 600, screenX: 600 }));
    if (ending === 'blur') h.windowEvents.blur();
    else h.canvasEvents[ending](h.event({ button: 2, buttons: 0 }));
    assert.equal(h.masks.at(-1).interacting, false);
    assert.ok(h.masks.at(-1).data.every(v => v === 0), '恢复真实掩码而非整窗接收');
  }
  const h = harness({ platform: 'tauri' }); h.app._hitMaskData.fill(0); h.click();
  assert.equal(h.captures.length, 0); assert.deepEqual(h.lines, []); assert.equal(h.service.procedural.isPlaying, false);
});

test('静止剪影保持TTL心跳，窗口移动和DPI/尺寸改变不会被相同掩码去重', () => {
  const h = harness({ platform: 'tauri' });
  const pixels = new Uint8ClampedArray(96 * 96 * 4).fill(255);
  Object.assign(h.app, { _model: { isReady: () => true },
    _hitMaskCanvas: { width: 96, height: 96 }, _hitMaskCtx: {
      clearRect() {}, save() {}, translate() {}, scale() {}, drawImage() {}, restore() {}, fillRect() {},
      getImageData: () => ({ data: pixels }),
    }, _chatView: { hitRects: () => [] },
  });
  h.setTime(200); h.app._maybeSendHitMask();
  const initial = h.masks.length;
  h.app._winPhysX = 321; h.app._winPhysY = -123; h.setTime(400); h.app._maybeSendHitMask();
  assert.equal(h.masks.length, initial + 1); assert.equal(h.masks.at(-1).winX, 321); assert.equal(h.masks.at(-1).winY, -123);
  h.app._scaleFactor = 1.5; h.setTime(600); h.app._maybeSendHitMask();
  assert.equal(h.masks.at(-1).winW, 1200); assert.equal(h.masks.at(-1).winH, 1200);
  const before = h.masks.length; h.setTime(800); h.app._maybeSendHitMask();
  assert.equal(h.masks.length, before, '仍保留短期去重');
  h.setTime(1800); h.app._maybeSendHitMask(); assert.equal(h.masks.length, before + 1, '在1.5s TTL前刷新');
});

test('Android局部舞台按整窗映射掩码，气泡上方留白穿透且人物和聊天入口仍命中', () => {
  const h = harness({ platform: 'android' });
  const maskCanvas = { width: 0, height: 0 };
  let pixels, tx = 0, ty = 0;
  const ctx = {
    clearRect() { pixels = new Uint8ClampedArray(maskCanvas.width * maskCanvas.height * 4); },
    save() {}, restore() { tx = 0; ty = 0; },
    translate(x, y) { tx += x; ty += y; },
    paint(x, y, w, height) {
      for (let row = 0; row < maskCanvas.height; row++) for (let col = 0; col < maskCanvas.width; col++) {
        if (col + .5 >= x && col + .5 < x + w && row + .5 >= y && row + .5 < y + height)
          pixels[(row * maskCanvas.width + col) * 4 + 3] = 255;
      }
    },
    drawImage(_canvas, x, y, w, height) { this.paint(x + tx, y + ty, w, height); },
    fillRect(x, y, w, height) { this.paint(x, y, w, height); },
    getImageData: () => ({ data: pixels }),
  };
  Object.assign(h.app, { _wrapWindow: true, _model: { isReady: () => true },
    _hitMaskCanvas: maskCanvas, _hitMaskCtx: ctx,
    _chatView: { hitRects: () => [{ left: 650, top: 130, width: 80, height: 60 }] },
  });
  h.app._canvas.getBoundingClientRect = () => ({ left: 160, top: 240, width: 480, height: 480 });
  h.setTime(200); h.app._maybeSendHitMask();
  const mask = h.androidMasks.at(-1);
  assert.equal(mask.cols, 96); assert.equal(mask.rows, 96);
  const hit = (x, y) => mask.data[Math.floor(y / 800 * mask.rows) * mask.cols + Math.floor(x / 800 * mask.cols)];
  assert.equal(hit(400, 80), '0', '气泡上方的透明区域不能被局部剪影拉伸占用');
  assert.equal(hit(400, 200), '0', '人物上方留白保持透明');
  assert.equal(hit(400, 400), '1', '人物仍可交互');
  assert.equal(hit(680, 150), '1', '聊天入口仍可点击');
  assert.equal(hit(100, 400), '0', '人物左右留白保持透明');
  assert.equal(hit(400, 770), '0', '人物下方留白保持透明');
});

test('监听降级提示区域加入Windows命中掩码，成功移除提示后恢复穿透', () => {
  const h = harness({ platform: 'tauri' }), pixels = new Uint8ClampedArray(96 * 96 * 4), fills = [];
  Object.assign(h.app, { _model: { isReady: () => true },
    _shellSyncNotice: { getBoundingClientRect: () => ({ left: 100, top: 50, width: 200, height: 100 }) },
    _hitMaskCanvas: { width: 96, height: 96 }, _hitMaskCtx: {
      clearRect() { pixels.fill(0); }, save() {}, translate() {}, scale() {}, drawImage() {}, restore() {},
      fillRect(x, y, w, h) {
        fills.push([x, y, w, h]);
        for(let row=y;row<Math.min(96,y+h);row++)for(let col=x;col<Math.min(96,x+w);col++)pixels[(row*96+col)*4+3]=255;
      }, getImageData: () => ({ data: pixels }),
    }, _chatView: { hitRects: () => [] },
  });
  h.setTime(200); h.app._maybeSendHitMask();
  assert.deepEqual(fills, [[12, 6, 25, 13]]);assert.equal(h.masks.at(-1).data[8 * 96 + 14], 1);
  h.app._shellSyncNotice = null; h.setTime(400); h.app._maybeSendHitMask();
  assert.ok(h.masks.at(-1).data.every(v => v === 0));
});

test('人物合成透明度与原始Alpha剪影分离，五档显示均不修改命中阈值', async () => {
  const h = harness({ platform: 'tauri' });
  const pixels = new Uint8ClampedArray(96 * 96 * 4);
  for (let i = 0; i < 96 * 96; i++) pixels[i * 4 + 3] = i % 2 ? 255 : 0;
  Object.assign(h.app, { _model: { isReady: () => true }, _chatView: { hitRects: () => [] },
    _hitMaskCanvas: { width: 96, height: 96 }, _hitMaskCtx: {
      clearRect() {}, save() {}, translate() {}, scale() {}, drawImage() {}, restore() {}, fillRect() {},
      getImageData: () => ({ data: pixels }),
    },
  });
  for (const [i, opacity] of [100, 75, 50, 25, 0].entries()) {
    h.app._applyPetDisplay({ petOpacity: opacity, fullClickThrough: false });
    h.setTime((i + 1) * 1200); h.app._maybeSendHitMask();
    assert.equal(h.app._canvas.style.opacity, String(opacity / 100));
    assert.ok(h.masks.at(-1).data.every((v, j) => v === j % 2));
    assert.equal(h.app._fullClickThrough, opacity === 0, '0%自动安全穿透，不改变显式开关');
  }
  await h.app._displaySync;
});

test('完全穿透结束真实手势并释放capture，关闭后保留透明格并立即恢复互动', async () => {
  const h = harness({ platform: 'tauri' });
  h.app._hitMaskData[0] = 0;
  const original = h.app._hitMaskData;
  h.canvasEvents.pointerdown(h.event());
  h.canvasEvents.pointermove(h.event({ clientX: 420, screenX: 420 }));
  assert.equal(h.app._dragging, true); assert.deepEqual(h.captures, [1]);
  h.app._applyPetDisplay({ petOpacity: 50, fullClickThrough: true });
  assert.deepEqual(h.captures, []); assert.equal(h.app._activePointerId, null);
  assert.equal(h.app._dragging, false); assert.equal(h.app._leftDown, false);
  const lines = h.lines.length;
  h.click(); h.windowEvents.blur();
  assert.equal(h.lines.length, lines, 'full时不触发点击');
  assert.equal(h.app._hitMaskData, original, '不能清空或替换真实剪影');
  h.app._applyPetDisplay({ petOpacity: 50, fullClickThrough: false });
  assert.equal(h.masks.at(-1).data[0], 0); assert.equal(h.masks.at(-1).data[1], 1);
  h.click(); assert.equal(h.lines.length, lines + 1, '半透明人物恢复真实点击路径');
  await h.app._displaySync;
});

test('人物完全穿透及0%仍发布聊天按钮边界，移动和隐藏不被相同Alpha去重吞掉', async () => {
  const h = harness({ platform: 'tauri' });
  let rect = { left: 300, top: 600, width: 120, height: 40 };
  const pixels = new Uint8ClampedArray(96 * 96 * 4);
  const launcher = { hidden: false, getBoundingClientRect: () => rect };
  Object.assign(h.app, { _chatLauncher: launcher, _model: { isReady: () => true },
    _chatView: { hitRects: () => [] },
    _hitMaskCanvas: { width: 96, height: 96 }, _hitMaskCtx: {
      clearRect() {}, save() {}, translate() {}, scale() {}, drawImage() {}, restore() {}, fillRect() {},
      getImageData: () => ({ data: pixels }),
    },
  });
  for (const opacity of [100, 0]) {
    h.app._applyPetDisplay({ petOpacity: opacity, fullClickThrough: true });
    h.setTime(200); h.app._maybeSendHitMask();
    assert.deepEqual(Array.from(h.masks.at(-1).launcherRect), [300 / 800, 600 / 800, 120 / 800, 40 / 800]);
    const before = h.lines.length; h.click();
    assert.equal(h.lines.length, before, '保留按钮边界不应恢复人物互动');
  }
  const sent = h.masks.length;
  rect = { ...rect, left: 301 };
  h.setTime(240); h.app._maybeSendHitMask();
  assert.equal(h.masks.length, sent + 1, '按钮几何变化绕过120ms节流及相同Alpha去重');
  assert.equal(h.masks.at(-1).launcherRect[0], 301 / 800);
  launcher.hidden = true;
  h.setTime(260); h.app._maybeSendHitMask();
  assert.equal(h.masks.at(-1).launcherRect, null, '隐藏按钮后删除原生命中例外');
  await h.app._displaySync;
});

test('快速切换通过串行IPC收敛最后状态，只调用pet专属命令', async () => {
  const calls = []; let active = 0, maximum = 0, release;
  const h = harness({ platform: 'tauri', invoke: async (command, args) => {
    active++; maximum = Math.max(maximum, active);
    if (!calls.length) await new Promise(resolve => { release = resolve; });
    calls.push([command, args]); active--;
  } });
  h.app._applyPetDisplay({ petOpacity: 100, fullClickThrough: true });
  await new Promise(resolve => setTimeout(resolve, 0));
  for (let i = 0; i < 20; i++) h.app._applyPetDisplay({ petOpacity: 50, fullClickThrough: i % 2 === 0 });
  assert.equal(calls.length, 0, '首个请求未完成前不得发送更新的模式');
  release(); await h.app._displaySync;
  assert.equal(maximum, 1); assert.equal(h.app._fullClickThrough, false);
  assert.equal(calls.at(-2)[0], 'set_pet_click_through'); assert.equal(calls.at(-2)[1].enabled, false);
  assert.equal(calls.at(-1)[0], 'sync_click_through_menu'); assert.equal(calls.at(-1)[1].checked, false);
  assert.ok(calls.every(([name]) => ['set_pet_click_through', 'sync_click_through_menu'].includes(name)));
});

test('Android主界面始终可交互，悬浮窗0%与完全穿透通过独立桥接恢复', () => {
  const main = harness({ platform: 'android' });
  main.app._applyPetDisplay({ petOpacity: 0, fullClickThrough: true });
  assert.equal(main.app._fullClickThrough, false, '不能禁用含聊天的Activity');
  const overlay = harness({ platform: 'android' }); overlay.app._wrapWindow = true;
  overlay.app._applyPetDisplay({ petOpacity: 0, fullClickThrough: false });
  assert.equal(overlay.app._fullClickThrough, true);
  assert.equal(overlay.app._canvas.style.opacity, '', 'Android 悬浮窗由原生 params.alpha 承担透明度，不与 CSS 叠加');
  overlay.app._applyPetDisplay({ petOpacity: 75, fullClickThrough: false });
  assert.equal(overlay.app._fullClickThrough, false);
  assert.equal(overlay.app._canvas.style.opacity, '');
  overlay.app._applyPetDisplay({ petOpacity: 100, fullClickThrough: false });
  assert.equal(overlay.app._fullClickThrough, false);
  assert.deepEqual(overlay.displayCalls, [{ opacity: 0, full: false }, { opacity: 75, full: false }, { opacity: 100, full: false }]);
  overlay.click(); assert.equal(overlay.lines.length, 1);
});

test('旧配置升级及非法透明度安全回退，显示与穿透持久化独立于聊天设置', () => {
  let raw = null;
  const settings = load('settings', {}, { localStorage: { getItem: () => raw, setItem: (_key, value) => { raw = value; } } });
  raw = JSON.stringify({ mirror: true, chatBackgroundDim: .2 });
  assert.equal(settings.loadSettings().petOpacity, 100); assert.equal(settings.loadSettings().fullClickThrough, false);
  for (const value of [null, '', '0', 'bad', Infinity]) assert.equal(settings.clampPetOpacity(value), 100);
  assert.equal(settings.clampPetOpacity(-10), 0); assert.equal(settings.clampPetOpacity(130), 100);
  assert.equal(settings.clampPetOpacity(52), 50);
  const saved = { ...settings.loadSettings(), petOpacity: 25, fullClickThrough: true };
  settings.saveSettings(saved); const restored = settings.loadSettings();
  assert.equal(restored.petOpacity, 25); assert.equal(restored.fullClickThrough, true);
  assert.equal(restored.mirror, true); assert.equal(restored.chatBackgroundDim, .2);
});

test('Android身体触摸：手指轻微滚动仍算点击且不触发前端拖动，长距离轻扫既不点击也不拖动', () => {
  for (const wrap of [true, false]) {
    const h = harness({ platform: 'android' }); h.app._wrapWindow = wrap; h.area('body');
    const moved = [];
    h.app._moveWindowBy = (...d) => moved.push(d);
    h.canvasEvents.pointerdown(h.event({ pointerType: 'touch' }));
    h.canvasEvents.pointermove(h.event({ pointerType: 'touch', clientX: 410, screenX: 410 }));
    assert.equal(h.app._dragging, false, '10px 手指滚动不是拖动');
    h.canvasEvents.pointerup(h.event({ pointerType: 'touch', buttons: 0, clientX: 410, screenX: 410 }));
    h.advance(100);
    assert.equal(h.service.procedural.isPlaying, true, '容差内仍是一次点击');
    for (let i = 0; i < 80; i++) h.advance(16);
    const lines = h.lines.length;
    h.advance(4000);
    h.canvasEvents.pointerdown(h.event({ pointerType: 'touch' }));
    h.canvasEvents.pointermove(h.event({ pointerType: 'touch', clientX: 480, screenX: 480 }));
    h.canvasEvents.pointerup(h.event({ pointerType: 'touch', buttons: 0, clientX: 480, screenX: 480 }));
    h.advance(100);
    assert.equal(h.app._dragging, false); assert.deepEqual(moved, []);
    assert.equal(h.service.procedural.isPlaying, false, '轻扫不算点击');
    assert.equal(h.lines.length, lines);
    assert.equal(h.app._dragCandidate, false); assert.equal(h.app._touchClickCandidateActive, false);
  }
});

test('镜像抚摸跟随画面手势方向，静止微抖不延长移动计时，渐进红晕与柔和猫耳放松同步激活', () => {
  const h = harness();
  h.service.hitAreas.mirrored = true;
  h.area('head');
  h.service.onPointerDown(h.ctx(400, true));
  h.stroke();
  assert.equal(h.service.petting.state, 'petting');
  // 向右滑动（vel > 0）在镜像下应给出负 AngleX，使角色面向画面右侧
  for (let i = 1; i <= 15; i++) {
    h.advance(1000 / 60);
    h.service.onPointerMove(h.ctx(400 + i * 3, true));
  }
  assert.ok(h.writes.offsets[0] < -1, `镜像右滑应转负角: ${h.writes.offsets[0]}`);
  assert.ok(Math.abs(h.writes.offsets[3]) > 0.2, '抚摸期间应带动轻微身体偏转');
  assert.equal(h.writes.ears[0], true, '抚摸期间应柔和放平猫耳');
  assert.ok(h.writes.ears[1] > 0.2 && h.writes.ears[1] <= 0.8 && h.writes.ears[2] > 0.2 && h.writes.ears[2] <= 0.8);
  assert.equal(h.writes.cheek[0], true, '持续抚摸应产生渐进红晕');
  // 静止微抖（<1.5px）不应刷新 _lastInputMs：0.5s 后回到放松/中性，且不计入活跃耗时
  const elapsedBefore = h.service.petting._sessionElapsedMs;
  for (let i = 0; i < 35; i++) {
    h.advance(16);
    h.service.onPointerMove(h.ctx(445 + (i % 2) * 0.4, true));
  }
  assert.ok(h.service.petting._sessionElapsedMs - elapsedBefore < 160, '静止抖动不应继续累计有效抚摸时长');
});

test('DPR归一化CSS像素、高频鼠标防尖峰、快速摇晃触发晕眩且保持拎起、抬升期间保持60fps', () => {
  const h = harness({ platform: 'tauri' });
  const { LiftPose } = load('lift-pose');
  Object.assign(h.app, {
    _dpr: 2, _scaleFactor: 2, _model: { isReady: () => true, isActionPlaying: false, boundsW: 1, boundsH: 1, boundsAspect: 0.6 },
    _lift: new LiftPose(), _liftPivot: null, _settings: { mirror: false, batterySaver: false },
    _modelViewportTransform: () => ({ scale: 400, originX: 400, originY: 400 }),
    _modelPointAt: () => ({ x: 0, y: 0.3 }), _hitEventNorm: e => ({ nx: e.clientX / 400, ny: e.clientY / 400 }),
  });
  h.app._canvas.width = 800;
  h.app._canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 400 });
  const ctx = h.app._ctx(h.event({ clientX: 200, clientY: 100 }), false);
  assert.equal(ctx.pxX, 200, 'pxX 应为 CSS 像素而非乘 DPR 的物理像素');

  // 模拟 1000Hz 高回报率慢速拖动（~83 CSS px/s，每 12ms 步进 1px）：单步 1ms 整数步长不应误触发 drag.fast
  h.area('body');
  h.canvasEvents.pointerdown(h.event({ clientX: 100, screenX: 100 }));
  h.canvasEvents.pointermove(h.event({ clientX: 110, screenX: 110 }));
  assert.equal(h.app._dragging, true);
  let slowX = 110;
  for (let i = 1; i <= 120; i++) {
    h.setTime(i);
    if (i % 12 === 0) slowX += 1;
    h.canvasEvents.pointermove(h.event({ clientX: slowX, screenX: slowX }));
  }
  h.canvasEvents.pointerup(h.event({ buttons: 0, clientX: slowX, screenX: slowX }));
  assert.equal(h.lines.at(-1) === 'drag.fast', false, '1000Hz 慢速拖动不应误触 drag.fast');

  // 模拟高 DPI 下轻快拖动（~200 CSS px/s）：应稳定触发 drag.fast
  h.lines.length = 0;
  h.setTime(300);
  h.canvasEvents.pointerdown(h.event({ clientX: 100, screenX: 100 }));
  h.canvasEvents.pointermove(h.event({ clientX: 108, screenX: 108 }));
  for (let i = 1; i <= 10; i++) {
    h.setTime(300 + i * 16);
    h.canvasEvents.pointermove(h.event({ clientX: 108 + i * 3.2, screenX: 108 + i * 3.2 }));
  }
  h.canvasEvents.pointerup(h.event({ buttons: 0, clientX: 140, screenX: 140 }));
  assert.equal(h.lines.at(-1), 'drag.fast', '高 DPI 下的轻快拖动（200 CSS px/s）应触发 drag.fast');

  // 模拟高 DPI 下轻快往返摇晃（~15px 幅度）：拖动中触发流泪表情、身体摇晃且保持 holding 姿态
  h.lines.length = 0;
  h.expressions.length = 0;
  h.setTime(3500);
  h.canvasEvents.pointerdown(h.event({ clientX: 200, screenX: 200 }));
  h.canvasEvents.pointermove(h.event({ clientX: 210, screenX: 210 }));
  const xs = [226, 210, 226, 210, 226, 210];
  let now = 3540;
  for (const x of xs) {
    now += 80;
    h.setTime(now);
    h.canvasEvents.pointermove(h.event({ clientX: x, screenX: x }));
  }
  assert.ok(h.lines.includes('drag.fast'), '高 DPI 下小幅度快速往返摇晃应在拖动中触发晕眩台词');
  assert.equal(h.expressions.at(-1), 'sad', '拖动中快速往返摇晃应切换为流泪表情 sad');
  assert.equal(h.service.procedural.isHolding, true, '触发摇晃反应时必须保持被拎起姿态');
  let maxBodyZ = 0, minBodyZ = 0, maxBodyX = 0, minBodyX = 0;
  for (let i = 0; i < 40; i++) {
    now += 20;
    h.setTime(now);
    h.service.tick(20);
    const bodyX = h.writes.offsets[3];
    const bodyZ = h.writes.tilt[1];
    maxBodyX = Math.max(maxBodyX, bodyX);
    minBodyX = Math.min(minBodyX, bodyX);
    maxBodyZ = Math.max(maxBodyZ, bodyZ);
    minBodyZ = Math.min(minBodyZ, bodyZ);
  }
  assert.ok(maxBodyZ > 2 && minBodyZ < -2, `被转晕期间身体应有明显左右摇晃: ${minBodyZ}..${maxBodyZ}`);
  assert.ok(maxBodyX > 2 && minBodyX < -2, `被转晕期间身体应有往复扭转摇晃: ${minBodyX}..${maxBodyX}`);
  // 松手前再推进至摇晃自然收尾，确认回归标准拎起姿态
  now += 1500;
  h.setTime(now);
  h.service.tick(20);
  assert.ok(Math.abs(h.writes.tilt[1]) < 0.05, '晕眩摇晃结束后身体侧倾应回正');
  h.canvasEvents.pointerup(h.event({ buttons: 0, clientX: 210, screenX: 210 }));
  h.app._lift.setHolding(true);
  h.app._lift.setVelocity(1000);
  h.app._lift.update(1 / 60);
  h.app._lift.setHolding(false);
  assert.equal(h.app._interactionBoost(now + 1000), true, 'LiftPose 回荡收尾期间仍保持 60fps 升帧');
});

test('拖动中摇晃转晕在途松手不被drag.fast/slow覆盖，保持流泪表情与身体摇晃并平滑收尾', () => {
  const h = harness({ platform: 'tauri' });
  h.setTime(1000);
  h.service.dragReaction.beginDrag();
  h.service.dragReaction.onDragMove(500);
  h.service.beginHold();
  h.advance(240);
  h.service.onDragShake();
  assert.deepEqual(h.expressions, ['sad']);
  // 在峰值附近松手，验证不触发 drag.fast 覆盖表情，且转晕身体摇晃延续到自然收尾
  h.advance(110);
  const beforeOffsets = [...h.writes.offsets];
  const beforeTilt = [...h.writes.tilt];
  h.service.onClick(h.ctx(400, false), true);
  h.service.tick(0);
  assert.equal(h.service.procedural.isHolding, false);
  assert.equal(h.service.procedural.isHoldDizzyActive, true, '松手后应延续转晕摇晃');
  assert.equal(h.service.isBusy, true, '转晕摇晃未结束前保持忙碌，防止聊天表情提前覆盖');
  assert.deepEqual(h.expressions, ['sad'], '松手后不应被 drag.fast/drag.slow 表情覆盖');
  h.writes.offsets.forEach((v, i) => assert.ok(Math.abs(v - beforeOffsets[i]) < 0.01, `松手交接 offsets[${i}] 不跳变`));
  h.writes.tilt.forEach((v, i) => assert.ok(Math.abs(v - beforeTilt[i]) < 0.01, `松手交接 tilt[${i}] 不跳变`));

  let maxBodyZ = 0, minBodyZ = 0;
  for (let i = 0; i < 40; i++) {
    h.advance(20);
    maxBodyZ = Math.max(maxBodyZ, h.writes.tilt[1]);
    minBodyZ = Math.min(minBodyZ, h.writes.tilt[1]);
  }
  assert.ok(maxBodyZ > 1 && minBodyZ < -1, `松手后仍应继续完成转晕身体摇晃: ${minBodyZ}..${maxBodyZ}`);
  for (let i = 0; i < 60; i++) h.advance(20);
  assert.equal(h.service.procedural.isHoldDizzyActive, false);
  assert.equal(h.service.isBusy, false);
  assert.deepEqual(h.writes.offsets, [0, 0, 0, 0]);
  assert.ok(Math.abs(h.writes.tilt[1]) < 0.01);
});

test('聊天表情保持期间开始拖动摇晃，同帧内立即让位给流泪表情', () => {
  const h = harness({ platform: 'tauri' });
  const { ChatPerformance } = load('chat/performance');
  let expr = null;
  const model = { isReady: () => true, startExpression: name => { expr = name; return true; }, getCurrentExpression: () => expr };
  const perf = new ChatPerformance({
    expressions: () => ['happy', 'sad'], actions: () => [],
    expression: () => expr,
    express: name => { expr = name; },
    clearExpression: () => { expr = null; },
    play() {},
    busy: () => h.app._dragging || h.app._leftDown || h.service.isBusy,
  }, () => 0);
  Object.assign(h.app, { _model: model, _chatPerformance: perf, _stateEngine: { definition: { expression: null } }, _reactionExpressionTimer: null });
  perf.cue({ expression: 'happy' });
  assert.equal(expr, 'happy');
  assert.equal(perf.applied, true);

  h.app._leftDown = true;
  h.app._dragging = true;
  h.app._expressForReaction('sad', null);
  assert.equal(expr, 'sad', '同帧触发摇晃时聊天表情必须先让位，不能拦截流泪表情');
  assert.equal(perf.applied, false);
});

test('同部位独立连点升级、生气抢占旧气泡、桌面悬停光标与轻抖不占用忙碌态', () => {
  const h = harness({ platform: 'tauri' });
  Object.assign(h.app, {
    _model: { isReady: () => true, isActionPlaying: false },
    _hitEventNorm: () => ({ nx: 0.5, ny: 0.2 }),
  });
  // 混合点击不同部位，第 5 次点击 head 不应直接触发 click.head.annoyed
  for (const area of ['hand', 'tablet', 'shoulder_left', 'hem', 'head']) {
    h.area(area);
    h.advance(100);
    h.click();
  }
  assert.equal(h.lines.at(-1), 'click.head');

  // 对同一部位连续点击 5 次：即使前一条气泡仍在播放，第 5 次 annoyed 也应抢占更新台词
  h.service.clickSequence.reset();
  h.lines.length = 0;
  h.area('face');
  h.click();
  assert.equal(h.lines.length, 1);
  h.speaking(true);
  h.advance(100); h.click(); // 2 -> normal (blocked by speaking)
  h.advance(100); h.click(); // 3 -> repeat (blocked by speaking)
  assert.equal(h.lines.length, 1);
  h.advance(100); h.click(); // 4
  h.advance(100); h.click(); // 5 -> annoyed (urgent: true, preempts stale reaction bubble)
  assert.equal(h.lines.at(-1), 'click.face.annoyed');

  // 桌面鼠标悬停提示对应光标且不触发额外耳动，也不占用忙碌态
  h.speaking(false);
  for (let i = 0; i < 60; i++) h.advance(16);
  h.area('ear_left');
  h.advance(5000);
  h.canvasEvents.pointermove(h.event({ buttons: 0, pointerType: 'mouse' }));
  assert.equal(h.app._canvas.style.cursor, 'pointer');
  h.advance(16);
  assert.deepEqual(h.writes.ears, [false, 0, 0], '桌面悬停耳朵不应触发额外耳动');
  h.area('hand');
  h.canvasEvents.pointermove(h.event({ buttons: 0, pointerType: 'mouse', clientX: 250, screenX: 250 }));
  h.advance(16);
  assert.deepEqual(h.writes.ears, [false, 0, 0], '桌面悬停手部不应触发额外耳动');
  assert.equal(h.service.isBusy, false);
  h.area('body');
  h.canvasEvents.pointermove(h.event({ buttons: 0, pointerType: 'mouse' }));
  assert.equal(h.app._canvas.style.cursor, 'grab');
});

test('表情感知眼覆盖释放：happy/sleepy 表情下抚摸结束与程序微动收尾不强行睁眼到 1.0', () => {
  const { EyeOverrideChannel } = load('overlay');
  for (const baseOpen of [0, 0.2]) {
    let now = 0;
    const globals = { performance: { now: () => now } };
    const recognizer = load('interaction/petting-recognizer', {}, globals);
    const petting = load('interaction/petting-controller', { './petting-recognizer': recognizer }, globals);
    const procedural = load('interaction/procedural', {}, globals);
    const { InteractionService } = load('interaction/interaction', {
      './petting-controller': petting, './procedural': procedural,
    }, globals);
    const chEye = new EyeOverrideChannel({ left: 'L', right: 'R' });
    const params = new Map([['L', baseOpen], ['R', baseOpen]]);
    const model = {
      getParameterValueById: id => params.get(id) ?? baseOpen,
      setParameterValueById: (id, v) => params.set(id, v),
    };
    const target = {
      getInteractionParamInfo: () => ({
        angleXMin: -30, angleXMax: 30, angleYMin: -30, angleYMax: 30,
        angleZMin: -30, angleZMax: 30, bodyXMin: -10, bodyXMax: 10,
        eyeLMin: 0, eyeLMax: 1, eyeRMin: 0, eyeRMax: 1, hasEyes: true,
      }),
      setInteractionOffsets() {},
      setEarInteraction() {},
      setFaceCheek() {},
      setPettingLookAtReduction() {},
      setEyeOverride(enabled, left, right, side = 'both') {
        chEye.enabled = enabled; chEye.left = left; chEye.right = right; chEye.side = side;
      },
    };
    let area = 'head';
    const s = new InteractionService({
      hitAreas: { hitAreaAt: () => area, isInHeadPetZone: () => area === 'head', isInPettableHead: () => area === 'head', mirrored: false },
      getTarget: () => target,
      reactions: reactionStub({ actionFor: () => 'nuzzle' }),
      host: reactionHost(),
      pettingHost: { isDialogueActive: () => false },
    });
    const step = (dtMs = 16, checkRelease = true) => {
      now += dtMs;
      s.tick(dtMs);
      params.set('L', baseOpen);
      params.set('R', baseOpen);
      chEye.apply(model, dtMs / 1000);
      if (checkRelease) {
        assert.ok(params.get('L') <= baseOpen + 0.02 && params.get('R') <= baseOpen + 0.02,
          `base=${baseOpen} 时不应误弹开到 1.0: L=${params.get('L')}, R=${params.get('R')}`);
      }
    };
    const ctx = (x, sec = true) => ({ normX: 0.5, normY: 0.2, pxX: x, pxY: 200, dtSeconds: 1 / 60, leftPressed: !sec, isSecondary: sec });
    s.onPointerDown(ctx(400, true));
    for (let i = 1; i <= 60; i++) {
      s.onPointerMove(ctx(400 + 35 * Math.sin((i / 60) * Math.PI * 2), true));
      step();
    }
    s.onPointerUp(ctx(400, true));
    for (let i = 0; i < 45; i++) step();
    area = 'face';
    s.onClick(ctx(400, false), false);
    for (let i = 0; i < 90; i++) step(16, i >= 15);
  }
});

test('还原原版耳朵判定：触控抚摸起手仅认 head_pet_zone、悬停头顶不触发耳动、ear_blink 保持原版单眼睁开曲线', async () => {
  const { readFileSync } = await import('node:fs');
  const { resolve, dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const areasDoc = JSON.parse(readFileSync(resolve(root, 'assets/interaction/aliya_hit_areas.json'), 'utf8'));
  const { HitAreas } = load('interaction/hit-areas', {
    '../embed': { assetUrl: p => p },
  }, { fetch: async () => ({ ok: true, json: async () => areasDoc }) });
  const ha = new HitAreas();
  await ha.load();
  // 原版耳区外侧不在 head_pet_zone 内，头顶中心在 head_pet_zone 内
  assert.equal(ha.isInHeadPetZone(0.26, 0.19), false, '左耳中心不进入 head_pet_zone');
  assert.equal(ha.isInHeadPetZone(0.70, 0.19), false, '右耳中心不进入 head_pet_zone');
  assert.equal(ha.isInHeadPetZone(0.50, 0.19), true, '头顶中心进入 head_pet_zone');

  const h = harness({ platform: 'tauri' });
  h.area('crown');
  h.advance(5000);
  h.canvasEvents.pointermove(h.event({ buttons: 0, pointerType: 'mouse' }));
  h.advance(16);
  assert.notEqual(h.writes.ears?.[0], true, '头顶悬停不应触发额外耳动');

  h.area('ear_left');
  h.click();
  for (let i = 0; i < 12; i++) h.advance(16); // ~192ms，已进入第 3 相位（240ms 单眼恢复）
  assert.equal(h.writes.eyes[0], true, '192ms 处仍处于单眼恢复相位');
  assert.equal(h.writes.eyes[3], 'right');
  for (let i = 0; i < 8; i++) h.advance(16); // ~320ms
  assert.equal(h.writes.eyes[0], true, '320ms 处单眼平滑睁开未提前中断');
  assert.ok(h.writes.eyes[1] > 0 && h.writes.eyes[1] < 1);
  for (let i = 0; i < 12; i++) h.advance(16); // ~512ms > 420ms
  assert.equal(h.writes.eyes[0], false, '完整 420ms 播完后才释放眼覆盖');
});

test('抚摸触觉震动：轻点不震，识别后按往返与滑动节律震动，静止不持续嗡鸣', () => {
  let now = 1000;
  const globals = { performance: { now: () => now } };
  const recognizer = load('interaction/petting-recognizer', {}, globals);
  const procedural = load('interaction/procedural', {}, globals);
  const petting = load('interaction/petting-controller', { './petting-recognizer': recognizer }, globals);
  const { InteractionService } = load('interaction/interaction', {
    './petting-controller': petting, './procedural': procedural,
  }, globals);
  const target = {
    getInteractionParamInfo: () => ({
      angleXMin: -30, angleXMax: 30, angleYMin: -30, angleYMax: 30,
      angleZMin: -30, angleZMax: 30, bodyXMin: -10, bodyXMax: 10,
      eyeLMin: 0, eyeLMax: 1, eyeRMin: 0, eyeRMax: 1, hasEyes: true,
    }),
    setInteractionOffsets() {}, setEyeOverride() {},
    setPettingLookAtReduction() {}, setEarInteraction() {}, setFaceCheek() {},
  };
  const haptics = [];
  const s = new InteractionService({
    hitAreas: { hitAreaAt: () => 'head', isInHeadPetZone: () => true, mirrored: false },
    getTarget: () => target,
    reactions: reactionStub(),
    host: reactionHost(),
    pettingHost: { isDialogueActive: () => false },
    onHaptic: pulse => haptics.push(pulse),
  });
  const ctx = (x, y = 200) => ({
    normX: 0.5, normY: 0.2, pxX: x, pxY: y, dtSeconds: 1 / 60, leftPressed: false, isSecondary: true, pointerType: 'touch',
  });

  // 1) 轻点头部（仅 pressed + tiny move + up）：不触发抚摸震动
  s.onPointerDown(ctx(400));
  now += 16;
  s.onPointerMove(ctx(403));
  s.onPointerUp(ctx(403));
  assert.equal(haptics.length, 0, '轻点未进入抚摸不应触发震动');

  // 2) 进入抚摸：先发 start，之后往返划动触发 stroke / reverse
  s.onPointerDown(ctx(400));
  for (let i = 1; i <= 75; i++) {
    now += 1000 / 60;
    const x = 400 + 36 * Math.sin((i / 60) * Math.PI * 2);
    s.onPointerMove(ctx(x));
    s.tick(1000 / 60);
  }
  assert.equal(s.petting.state, 'petting');
  assert.equal(haptics[0]?.kind, 'start', '识别成抚摸时触发 start 脉冲');
  const strokeOrRev = haptics.slice(1).filter(p => p.kind === 'stroke' || p.kind === 'reverse');
  assert.ok(strokeOrRev.length >= 6, `连续往返应触发密集且节律性的滑动/换向震动，实际=${haptics.length}`);
  assert.ok(haptics.every(p => p.durationMs >= 10 && p.durationMs <= 20 && p.amplitude > 0 && p.amplitude <= 120),
    '震动强度与时长保持短促有质感');

  // 3) 手指停在最后位置（静止或亚像素抖动 <1px）：不应继续累加触发震动
  const idleX = 400 + 36 * Math.sin((75 / 60) * Math.PI * 2);
  const countBeforeIdle = haptics.length;
  for (let i = 0; i < 60; i++) {
    now += 20;
    s.onPointerMove(ctx(idleX + (i % 2) * 0.4, 200));
  }
  assert.equal(haptics.length, countBeforeIdle, '手指静止或亚像素抖动不应继续震动');

  s.onPointerUp(ctx(idleX));
});

test('位打包编码、双缓冲掩码版本号、rAF 取消与画布矩形缓存按预期生效', async () => {
  const { PetApp, packHitMaskBitsBase64 } = load('pet-app', {
    './settings': load('settings'),
    './platform': { platform: 'tauri', isTouchDevice: false, androidShell: () => null },
  }, {
    performance: { now: () => 100 },
    window: { innerWidth: 800, innerHeight: 800 },
  });

  // 1) 位打包 Base64 与 Rust 端解码测试向量严格对齐
  assert.equal(packHitMaskBitsBase64(new Uint8Array([0, 1, 0, 1, 1, 0, 0, 1])), 'mg==');
  assert.equal(packHitMaskBitsBase64(new Uint8Array(0)), '');
  // 24 位（3 字节无填充）：[1,0,0,0,0,0,0,0, 0,1,0,0,0,0,0,0, 1,1,0,0,0,0,0,0] -> 0x01, 0x02, 0x03 -> AQID
  const bits24 = new Uint8Array(24);
  bits24[0] = 1; bits24[9] = 1; bits24[16] = 1; bits24[17] = 1;
  assert.equal(packHitMaskBitsBase64(bits24), 'AQID');

  // 2) 静止心跳复用双缓冲且不递增 maskVersion；剪影变动时递增 maskVersion
  const h = harness({ platform: 'tauri' });
  const pixels = new Uint8ClampedArray(96 * 96 * 4).fill(255);
  Object.assign(h.app, {
    _model: { isReady: () => true },
    _hitMaskCanvas: { width: 96, height: 96 },
    _hitMaskCtx: {
      clearRect() {}, save() {}, translate() {}, scale() {}, drawImage() {}, restore() {}, fillRect() {},
      getImageData: () => ({ data: pixels }),
    },
    _chatView: { hitRects: () => [] },
  });
  h.setTime(200); h.app._maybeSendHitMask();
  const v1 = h.masks.at(-1).maskVersion;
  h.setTime(1400); h.app._maybeSendHitMask();
  assert.equal(h.masks.at(-1).maskVersion, v1, '静止 1s TTL 心跳不递增 maskVersion（走 0 字节通道）');
  pixels[3] = 0;
  h.setTime(1700); h.app._maybeSendHitMask();
  assert.equal(h.masks.at(-1).maskVersion, v1 + 1, '剪影变动时递增 maskVersion 触发位打包重传');

  // 3) 暂停/覆盖时同时取消已挂起的 requestAnimationFrame
  const cancelledRafs = [];
  let nextRaf = 1;
  const { PetApp: RafPetApp } = load('pet-app', {
    './settings': load('settings'),
    './platform': { platform: 'android', isTouchDevice: true, androidShell: () => null },
  }, {
    performance: { now: () => 0 },
    requestAnimationFrame: () => nextRaf++,
    cancelAnimationFrame: id => cancelledRafs.push(id),
    window: { innerWidth: 400, innerHeight: 800 },
  });
  const rafApp = Object.create(RafPetApp.prototype);
  Object.assign(rafApp, {
    _running: true, _paused: false, _covered: false, _frameQueued: false,
    _frameTimerId: null, _frameRafId: null, _lastFrameTime: 0, _fpsCap: 60,
    _pinball: { bouncing: true }, _settings: { batterySaver: false },
    _syncBackgroundMotion() {}, _cancelPinball() {}, _hidePinballCatchHud() {},
    _cancelInteraction() {}, _resetDragState() {},
  });
  rafApp._scheduleFrame();
  assert.equal(rafApp._frameRafId, 1);
  rafApp.setPaused(true);
  assert.deepEqual(cancelledRafs, [1], 'setPaused(true) 必须取消挂起的 rAF');
  assert.equal(rafApp._frameRafId, null);
  assert.equal(rafApp._frameQueued, false);

  // 4) 有 ResizeObserver 时 _readCanvasRect 稳态零回流，标脏后再重读
  let rectReads = 0;
  const rectApp = Object.create(PetApp.prototype);
  Object.assign(rectApp, {
    _canvas: { getBoundingClientRect: () => ({ left: 10, top: 20, width: 300 + ++rectReads, height: 400 }) },
    _canvasResizeObserver: { observe() {} },
    _cachedCanvasRect: null,
    _canvasRectDirty: true,
  });
  const r1 = rectApp._readCanvasRect();
  const r2 = rectApp._readCanvasRect();
  assert.equal(rectReads, 1, '稳态复用缓存矩形，不重复调用 getBoundingClientRect');
  assert.deepEqual(r1, r2);
  rectApp._canvasRectDirty = true;
  const r3 = rectApp._readCanvasRect();
  assert.equal(rectReads, 2, '标脏后重新读取最新几何');
  assert.notEqual(r3.width, r1.width);

  // 5) 有 ResizeObserver 时 _readChatLauncherNorm 稳态零回流，标脏后再重读
  let launcherReads = 0;
  const launcherApp = Object.create(PetApp.prototype);
  Object.assign(launcherApp, {
    _chatLauncher: {
      hidden: false,
      getBoundingClientRect: () => ({ left: 100 + ++launcherReads, top: 600, width: 80, height: 30 }),
    },
    _canvasResizeObserver: { observe() {} },
    _launcherRectDirty: true,
    _cachedLauncherBox: null,
    _cachedLauncherNorm: null,
    _cachedLauncherViewW: 0,
    _cachedLauncherViewH: 0,
    _cachedLauncherHidden: true,
  });
  const l1 = launcherApp._readChatLauncherNorm();
  const l2 = launcherApp._readChatLauncherNorm();
  assert.equal(launcherReads, 1, '聊天入口稳态复用缓存，不触发每帧 getBoundingClientRect');
  assert.deepEqual(l1, l2);
  launcherApp._launcherRectDirty = true;
  const l3 = launcherApp._readChatLauncherNorm();
  assert.equal(launcherReads, 2, '聊天入口标脏后刷新几何');
  assert.notEqual(l3[0], l1[0]);

  // 6) createTauriHitMaskSender 单次 invoke 失败时重置版本缓存，下次心跳重传完整 dataBits
  const { createTauriHitMaskSender } = load('pet/hit-mask-controller', {}, { Uint8Array });
  const sentPayloads = [];
  let shouldFail = true;
  const sender = createTauriHitMaskSender(async (_cmd, args) => {
    sentPayloads.push(args);
    if (shouldFail) {
      shouldFail = false;
      throw new Error('ipc failed');
    }
  });
  const sampleMask = new Uint8Array([0, 1, 1, 0, 1, 0, 0, 1]);
  sender({ cols: 4, rows: 2, data: sampleMask, maskVersion: 1, interacting: false });
  await new Promise(resolve => setImmediate(resolve));
  sender({ cols: 4, rows: 2, data: sampleMask, maskVersion: 1, interacting: false });
  await new Promise(resolve => setImmediate(resolve));
  sender({ cols: 4, rows: 2, data: sampleMask, maskVersion: 1, interacting: false });
  assert.equal(typeof sentPayloads[0].dataBits, 'string');
  assert.equal(typeof sentPayloads[1].dataBits, 'string', '首次失败后下次心跳必须补传完整 dataBits');
  assert.equal(sentPayloads[2].dataBits, undefined, '成功后再发同版本才走 0 字节心跳');

  // 7) publishHitMask 对浮点 winPhysX/winPhysY 取整，避免分数 DPI/弹球坐标触发 Rust i32 反序列化失败
  const { publishHitMask } = load('pet/hit-mask-controller', {}, {
    Uint8Array,
    performance: { now: () => 123 },
    window: { innerWidth: 400, innerHeight: 600 },
  });
  const roundedPayloads = [];
  publishHitMask({
    platform: 'tauri',
    wrapWindow: false,
    cols: 4,
    alphaThreshold: 16,
    canvas: null,
    mirror: false,
    modelReady: true,
    skipSampling: false,
    interactionBusy: false,
    winPhysX: 123.75,
    winPhysY: -45.25,
    scaleFactor: 1.5,
    chatLauncher: null,
    shellSyncNotice: null,
    getAndroidShell: () => null,
    isPointerInteracting: () => true,
    readCanvasRect: () => ({ left: 0, top: 0, width: 400, height: 600 }),
    getExtraHitRects: () => [],
    hitMaskCanvas: null,
    hitMaskCtx: null,
    hitMaskData: sampleMask,
    hitMaskScratch: sampleMask,
    hitMaskVersion: 1,
    hitMaskRows: 2,
    hitMaskLastMs: 0,
    hitMaskSentMs: 0,
    hitMaskGeometry: '',
    hitMaskRect: { left: 10.4, top: 20.6, width: 100.2, height: 200.8 },
    hitMaskInteracting: false,
    hitMaskSend: (args) => roundedPayloads.push(args),
  }, null);
  assert.equal(roundedPayloads.length, 1);
  assert.equal(Number.isInteger(roundedPayloads[0].winX), true);
  assert.equal(Number.isInteger(roundedPayloads[0].winY), true);
  assert.equal(roundedPayloads[0].winX, 124);
  assert.equal(roundedPayloads[0].winY, -45);
});

test('Android 悬浮窗 hitMask：自适应分辨率，着色器/空帧保护，静置与自动动作零 GPU 回读，结构性变化即时刷新', () => {
  let now = 0;
  let reads = 0;
  let mode = 'empty'; // 'empty' | 'right' | 'left' | 'top'
  const androidMasks = [];
  const win = { innerWidth: 150, innerHeight: 200, addEventListener() {} };
  const { PetApp } = load('pet-app', {
    './settings': load('settings'),
    './platform': {
      platform: 'android',
      isTouchDevice: true,
      androidShell: () => ({
        setHitMask: (cols, rows, data) => androidMasks.push({ cols, rows, data }),
      }),
    },
  }, { performance: { now: () => now }, window: win });

  const maskCanvas = { width: 0, height: 0 };
  const ctx = {
    clearRect() {}, save() {}, restore() {}, translate() {}, scale() {}, drawImage() {}, fillRect() {},
    getImageData(_x, _y, w, h) {
      reads++;
      const data = new Uint8ClampedArray(w * h * 4);
      if (mode === 'right') {
        for (let row = 0; row < h; row++) {
          for (let col = Math.floor(w / 2); col < w; col++) data[(row * w + col) * 4 + 3] = 255;
        }
      } else if (mode === 'left') {
        for (let row = 0; row < h; row++) {
          for (let col = 0; col < Math.floor(w / 2); col++) data[(row * w + col) * 4 + 3] = 255;
        }
      } else if (mode === 'top') {
        for (let row = 0; row < Math.floor(h / 2); row++) {
          for (let col = 0; col < w; col++) data[(row * w + col) * 4 + 3] = 255;
        }
      }
      return { data };
    },
  };
  let actionPlaying = false;
  let catEarTransitioning = false;
  let shaderLoaded = false;
  const app = Object.assign(Object.create(PetApp.prototype), {
    _wrapWindow: true,
    _scaleFactor: 3,
    _winPhysX: 0,
    _winPhysY: 0,
    _settings: { mirror: false },
    _catEarsVisible: true,
    _fullClickThrough: false,
    _activePointerId: null,
    _dragging: false,
    _nativeDragging: false,
    _model: {
      isReady: () => true,
      get isShaderLoaded() { return shaderLoaded; },
      get isActionPlaying() { return actionPlaying; },
      get isCatEarTransitioning() { return catEarTransitioning; },
    },
    _canvas: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 150, height: 200 }) },
    _hitMaskCanvas: maskCanvas,
    _hitMaskCtx: ctx,
    _hitMaskData: new Uint8Array(0),
    _hitMaskScratch: new Uint8Array(0),
    _hitMaskVersion: 0,
    _hitMaskCols: 0,
    _hitMaskRows: 0,
    _hitMaskLastMs: 0,
    _hitMaskSentMs: 0,
    _hitMaskEmptyMs: null,
    _hitMaskPendingRest: false,
    _hitMaskGeometry: '',
    _hitMaskRect: { left: 0, top: 0, width: 0, height: 0 },
    _hitMaskInteracting: false,
    _hitMaskSend: null,
  });

  // 0) 着色器尚未加载完成时不回读也不下发空掩码；若着色器就绪但采到全透明空帧，同样拒收并在短退避后自动补采
  now = 20; app._maybeSendHitMask();
  assert.equal(reads, 0, '着色器未就绪时跳过 GPU 回读');
  assert.equal(androidMasks.length, 0);
  shaderLoaded = true;
  now = 40; app._maybeSendHitMask();
  assert.equal(reads, 1, '着色器就绪后首次尝试采样');
  assert.equal(androidMasks.length, 0, '采到全透明空帧不得下发空掩码清空 TouchableRegion');
  now = 80; app._maybeSendHitMask();
  assert.equal(reads, 1, '空帧短退避窗口内不高频重试');

  // 1) 真实画面绘制出来后，按 3 CSS px/格自适应为 50x67（而非小窗过采样的 96x128）
  mode = 'right';
  now = 160; app._maybeSendHitMask();
  assert.equal(reads, 2);
  assert.equal(androidMasks.length, 1);
  assert.equal(androidMasks[0].cols, 50);
  assert.equal(androidMasks[0].rows, 67);
  assert.equal(app._maskOpaqueAt({ clientX: 30, clientY: 100 }), false, '左半透明区应按 50 列判为穿透');
  assert.equal(app._maskOpaqueAt({ clientX: 120, clientY: 100 }), true, '右半不透明区应按 50 列判为命中');

  // 2) 静置待机、自动动作播放、手指互动、原生拖动期间均保持零 GPU 回读（窗口本地坐标自动随窗移动）
  for (let t = 400; t <= 4000; t += 300) {
    now = t;
    actionPlaying = t >= 1000 && t <= 2200;
    app._activePointerId = t >= 2500 && t <= 2800 ? 1 : null;
    app._nativeDragging = t >= 3100 && t <= 3400;
    app._maybeSendHitMask();
  }
  actionPlaying = false; app._activePointerId = null; app._nativeDragging = false;
  now = 4300; app._maybeSendHitMask();
  assert.equal(reads, 2, '静置、自动动作、互动与拖动均不得触发同步 GPU 回读');
  assert.equal(androidMasks.length, 1, '无结构变化时不得重复重建 TouchableRegion');

  // 3) 镜像翻转在动作中途触发：先立即采一次，动作结束后再补采一次干净静息轮廓，随后归零
  actionPlaying = true;
  mode = 'left';
  app._settings.mirror = true;
  now = 5000; app._maybeSendHitMask();
  assert.equal(reads, 3, '镜像翻转立即重采');
  assert.equal(androidMasks.length, 2);
  now = 5400; app._maybeSendHitMask();
  assert.equal(reads, 3, '动作进行中不再反复回读');
  actionPlaying = false;
  mode = 'top';
  now = 6000; app._maybeSendHitMask();
  assert.equal(reads, 4, '动作结束后补采一次静息轮廓');
  assert.equal(androidMasks.length, 3);
  now = 7000; app._maybeSendHitMask();
  assert.equal(reads, 4, '补采后恢复零回读');

  // 4) 猫耳开关触发淡变：淡变结束后自动补采一次最终轮廓
  app._catEarsVisible = false;
  catEarTransitioning = true;
  now = 8000; app._maybeSendHitMask();
  const afterEarStart = reads;
  now = 8100; app._maybeSendHitMask();
  assert.equal(reads, afterEarStart, '淡变中途不重复回读');
  catEarTransitioning = false;
  mode = 'right';
  now = 8400; app._maybeSendHitMask();
  assert.equal(reads, afterEarStart + 1, '猫耳淡变完成后补采最终轮廓');

  // 5) 完全穿透期间跳过回读；穿透期间若发生结构变化，关闭穿透后立即补采
  const beforeCt = reads;
  app._fullClickThrough = true;
  app._settings.mirror = false;
  now = 9000; app._maybeSendHitMask();
  assert.equal(reads, beforeCt, '完全穿透期间跳过回读');
  app._fullClickThrough = false;
  mode = 'left';
  now = 9300; app._maybeSendHitMask();
  assert.equal(reads, beforeCt + 1, '关闭穿透后检测到期间镜像变更，立刻补采');

  // 6) 放大缩放补间期间窗口已扩到终点，首帧先采保底轮廓，补间结束后自动补采最终放大轮廓
  const beforeScale = reads;
  const beforeScaleSent = androidMasks.length;
  win.innerWidth = 210;
  win.innerHeight = 280;
  app._canvas = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 210, height: 280 }) };
  app._scaleTween = { from: 100, to: 140, start: 10000, settled: true };
  mode = 'left';
  now = 10020; app._maybeSendHitMask();
  assert.equal(reads, beforeScale + 1, '外窗扩大首帧立即采保底轮廓');
  assert.equal(androidMasks.length, beforeScaleSent + 1);
  now = 10100; app._maybeSendHitMask();
  assert.equal(reads, beforeScale + 1, '缩放补间中途不重复回读');
  app._scaleTween = null;
  mode = 'top';
  now = 10250; app._maybeSendHitMask();
  assert.equal(reads, beforeScale + 2, '缩放补间结束后必须补采最终静息轮廓，防止放大区域穿透');
  assert.equal(androidMasks.length, beforeScaleSent + 2);
});
