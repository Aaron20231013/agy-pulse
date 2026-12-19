ObjC.import("Cocoa");
ObjC.import("Foundation");

var env = $.NSProcessInfo.processInfo.environment;
function getEnv(key, fallback) {
  var v = env.objectForKey($(key));
  return v && !v.isNil() ? ObjC.unwrap(v) : (fallback || "");
}

var BRIDGE_URL = getEnv("AGY_PULSE_ISLAND_URL", "");
var BRIDGE_TOKEN = getEnv("AGY_PULSE_ISLAND_TOKEN", "");
var PARENT_PID = parseInt(getEnv("AGY_PULSE_ISLAND_PARENT_PID", "0"), 10) || 0;
var DATA_DIR = getEnv("AGY_PULSE_DATA_DIR", "");
var HOST_ONLY = getEnv("AGY_PULSE_ISLAND_HOST_ONLY", "1") !== "0";
var THEME_MODE = getEnv("AGY_PULSE_THEME_MODE", "dark");
var LOCALE = getEnv("AGY_PULSE_LOCALE", "") === "zh" ? "zh" : "en";

if (!BRIDGE_URL || !BRIDGE_TOKEN || !/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+$/i.test(BRIDGE_URL)) {
  $.exit(0);
}

if (!DATA_DIR) {
  DATA_DIR = ObjC.unwrap($.NSHomeDirectory()) + "/.agy-pulse";
}
var LOCK_PATH = DATA_DIR + "/island-mac.lock";
var POS_PATH = DATA_DIR + "/island-pos.json";
var CFG_PATH = DATA_DIR + "/config.json";
var lastCfgMtime = 0;

var WIDTH = 278;
var COLLAPSED_H = 34;
var COLLAPSED_R = 17;
var EXPANDED_BASE_H = 108;
var EXPANDED_SESS_H = 138;
var EXPANDED_R = 14;
var POLL_VISIBLE_SEC = 2.5;
var POLL_HIDDEN_SEC = 6.0;

var I18N = {
  en: {
    idle: "Idle",
    cold: "Cold",
    waiting: "Waiting for turns",
    turnFmt: function (c, u) { return "Hit " + c + " / +" + u; },
    savedFmt: function (s) { return "Saved " + s; },
    mHost: function (on) { return "Antigravity only: " + (on ? "On" : "Off"); },
    mAuto: function (on) { return "Auto-launch: " + (on ? "On" : "Off"); },
    mThemeLight: "Switch to light glass",
    mThemeDark: "Switch to dark glass",
    mLang: "Language: 中文",
    mClose: "Close floating island"
  },
  zh: {
    idle: "待机",
    cold: "已冷",
    waiting: "等待对话数据",
    turnFmt: function (c, u) { return "命中 " + c + " / +" + u; },
    savedFmt: function (s) { return "省 " + s; },
    mHost: function (on) { return "仅在 Antigravity 内显示：" + (on ? "开" : "关"); },
    mAuto: function (on) { return "随 Antigravity 自动启动：" + (on ? "开" : "关"); },
    mThemeLight: "切换浅色毛玻璃",
    mThemeDark: "切换暗黑毛玻璃",
    mLang: "语言：English",
    mClose: "关闭本次悬浮条"
  }
};

function dict() {
  return I18N[LOCALE] || I18N.en;
}

function rgba(r, g, b, a) {
  return $.NSColor.colorWithSRGBRedGreenBlueAlpha(r / 255.0, g / 255.0, b / 255.0, a);
}

var ALIGN_LEFT = 0;
var ALIGN_CENTER = 1;
var ALIGN_RIGHT = 2;

var PALETTES = {
  dark: {
    pillBg: rgba(18, 21, 30, 0.68),
    border: rgba(255, 255, 255, 0.18),
    divider: rgba(255, 255, 255, 0.12),
    text: rgba(244, 245, 248, 1.0),
    textSub: rgba(184, 190, 201, 1.0),
    muted: rgba(164, 170, 181, 1.0),
    mutedSoft: rgba(255, 255, 255, 0.10),
    chipBg: rgba(255, 255, 255, 0.06),
    trackBg: rgba(255, 255, 255, 0.14),
    jade: rgba(71, 201, 155, 1.0),
    jadeSoft: rgba(71, 201, 155, 0.18),
    jadeGlowRgb: [71, 201, 155],
    amber: rgba(222, 176, 76, 1.0),
    amberSoft: rgba(222, 176, 76, 0.18),
    amberGlowRgb: [222, 176, 76],
    high: rgba(222, 146, 86, 1.0),
    highSoft: rgba(222, 146, 86, 0.20),
    highGlowRgb: [222, 146, 86],
    glowAlpha: 0.45
  },
  light: {
    pillBg: rgba(249, 250, 252, 0.64),
    border: rgba(36, 42, 54, 0.16),
    divider: rgba(36, 42, 54, 0.11),
    text: rgba(31, 36, 48, 1.0),
    textSub: rgba(92, 100, 114, 1.0),
    muted: rgba(107, 114, 128, 1.0),
    mutedSoft: rgba(36, 42, 54, 0.08),
    chipBg: rgba(36, 42, 54, 0.05),
    trackBg: rgba(36, 42, 54, 0.12),
    jade: rgba(22, 138, 99, 1.0),
    jadeSoft: rgba(22, 138, 99, 0.14),
    jadeGlowRgb: [22, 138, 99],
    amber: rgba(176, 120, 24, 1.0),
    amberSoft: rgba(176, 120, 24, 0.15),
    amberGlowRgb: [176, 120, 24],
    high: rgba(181, 101, 46, 1.0),
    highSoft: rgba(181, 101, 46, 0.15),
    highGlowRgb: [181, 101, 46],
    glowAlpha: 0.34
  }
};

var glowImageCache = {};
function getGlowImage(themeKey, toneKey, rgb, alpha) {
  var k = themeKey + ":" + toneKey;
  if (glowImageCache[k]) return glowImageCache[k];
  var size = 17;
  var img = $.NSImage.alloc.initWithSize($.NSMakeSize(size, size));
  img.lockFocus;
  $.NSColor.clearColor.set;
  $.NSRectFill($.NSMakeRect(0, 0, size, size));
  // 5 evenly-spaced stops ensure opacity reaches 0.0 well inside the circle edge (radius = 0.707 * diagonal)
  var stops = [alpha, alpha * 0.42, alpha * 0.10, 0.0, 0.0];
  var colors = $.NSMutableArray.arrayWithCapacity(stops.length);
  for (var i = 0; i < stops.length; i++) {
    colors.addObject(rgba(rgb[0], rgb[1], rgb[2], stops[i]));
  }
  var grad = $.NSGradient.alloc.initWithColors(colors);
  var circle = $.NSBezierPath.bezierPathWithOvalInRect($.NSMakeRect(0, 0, size, size));
  grad.drawInBezierPathRelativeCenterPosition(circle, $.NSMakePoint(0, 0));
  img.unlockFocus;
  glowImageCache[k] = img;
  return img;
}

function makeMonoFont(size, weight) {
  try {
    var f = $.NSFont.monospacedSystemFontOfSizeWeight(size, weight);
    if (f && !f.isNil()) return f;
  } catch (e) {}
  return $.NSFont.fontWithNameSize($("Menlo"), size);
}

var FONTS = {
  ctx: makeMonoFont(12, $.NSFontWeightSemibold),
  pct: makeMonoFont(10.5, $.NSFontWeightRegular),
  hit: makeMonoFont(11, $.NSFontWeightSemibold),
  ttl: makeMonoFont(10.5, $.NSFontWeightSemibold),
  title: $.NSFont.systemFontOfSizeWeight(11.5, $.NSFontWeightSemibold),
  cost: makeMonoFont(10.5, $.NSFontWeightSemibold),
  turn: makeMonoFont(10.5, $.NSFontWeightRegular),
  saved: makeMonoFont(10.5, $.NSFontWeightSemibold),
  chipName: $.NSFont.systemFontOfSizeWeight(10, $.NSFontWeightMedium),
  chipNameActive: $.NSFont.systemFontOfSizeWeight(10, $.NSFontWeightSemibold),
  chipPct: makeMonoFont(10, $.NSFontWeightRegular)
};

// Keep every ObjC delegate/target/timer retained for the lifetime of NSApp
var retainedObjects = [];
var currentMaskImage = null;

var fm = $.NSFileManager.defaultManager;
function ensureDataDir() {
  fm.createDirectoryAtPathWithIntermediateDirectoriesAttributesError($(DATA_DIR), true, $(), $());
}

function readJsonFile(p) {
  try {
    if (!fm.fileExistsAtPath($(p))) return null;
    var s = $.NSString.stringWithContentsOfFileEncodingError($(p), $.NSUTF8StringEncoding, $());
    if (!s || s.isNil()) return null;
    return JSON.parse(ObjC.unwrap(s));
  } catch (e) {
    return null;
  }
}

function writeJsonFile(p, obj) {
  try {
    ensureDataDir();
    var str = $(JSON.stringify(obj, null, 2) + "\n");
    str.writeToFileAtomicallyEncodingError($(p), true, $.NSUTF8StringEncoding, $());
  } catch (e) {}
}

var hasPosixKill = false;
try {
  ObjC.bindFunction("kill", ["int", ["int", "int"]]);
  hasPosixKill = true;
} catch (e) {}

function isPidAlive(pid) {
  if (!pid || pid <= 1) return false;
  if (hasPosixKill) {
    try {
      return $.kill(pid, 0) === 0;
    } catch (e) {}
  }
  var running = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
  return Boolean(running && !running.isNil());
}

function isIslandMacProcess(pid) {
  if (!pid || pid <= 1) return false;
  try {
    var task = $.NSTask.alloc.init;
    var pipe = $.NSPipe.pipe;
    var errPipe = $.NSPipe.pipe;
    task.launchPath = $("/bin/ps");
    task.setArguments($(["-p", String(pid), "-o", "args="]));
    task.standardOutput = pipe;
    task.standardError = errPipe;
    task.launch;
    var data = pipe.fileHandleForReading.readDataToEndOfFile;
    task.waitUntilExit;
    if (!data || data.isNil()) return false;
    var str = $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding);
    if (!str || str.isNil()) return false;
    var cmd = ObjC.unwrap(str);
    return cmd.indexOf("island-mac.js") !== -1 && cmd.indexOf("osascript") !== -1;
  } catch (e) {
    return false;
  }
}

// Single-instance lock cleanup (verify process identity before signaling to avoid PID-reuse kills)
ensureDataDir();
var myPid = $.NSProcessInfo.processInfo.processIdentifier;
var prevLock = readJsonFile(LOCK_PATH);
if (prevLock && prevLock.pid && prevLock.pid !== myPid && isPidAlive(prevLock.pid) && isIslandMacProcess(prevLock.pid)) {
  try {
    if (hasPosixKill) {
      $.kill(prevLock.pid, 15);
    } else {
      var killTask = $.NSTask.alloc.init;
      killTask.launchPath = $("/bin/kill");
      killTask.setArguments($(["-TERM", String(prevLock.pid)]));
      killTask.launch;
      killTask.waitUntilExit;
    }
  } catch (e) {}
}
writeJsonFile(LOCK_PATH, { pid: myPid, parentPid: PARENT_PID, ts: Date.now() });

function removeLock() {
  try {
    var cur = readJsonFile(LOCK_PATH);
    if (!cur || cur.pid === myPid) {
      fm.removeItemAtPathError($(LOCK_PATH), $());
    }
  } catch (e) {}
}

function getFallbackScreen() {
  var main = $.NSScreen.mainScreen;
  if (main && !main.isNil()) return main;
  var screens = $.NSScreen.screens;
  if (screens && screens.count > 0) return screens.objectAtIndex(0);
  return null;
}

function getScreenForPoint(x, y) {
  var screens = $.NSScreen.screens;
  var count = screens ? screens.count : 0;
  for (var i = 0; i < count; i++) {
    var sc = screens.objectAtIndex(i);
    var fr = sc.frame;
    if (x >= fr.origin.x && x <= fr.origin.x + fr.size.width && y >= fr.origin.y && y <= fr.origin.y + fr.size.height) {
      return sc;
    }
  }
  return getFallbackScreen();
}

function clampOrigin(x, topY, w, h) {
  var sc = getScreenForPoint(x + w / 2, topY - h / 2);
  if (!sc) return { x: Math.round(x), topY: Math.round(topY) };
  var vf = sc.visibleFrame;
  var minX = vf.origin.x + 8;
  var maxX = vf.origin.x + vf.size.width - w - 8;
  var maxTopY = vf.origin.y + vf.size.height - 6;
  var minTopY = vf.origin.y + h + 8;
  var nx = Math.max(minX, Math.min(maxX, x));
  var nTopY = Math.max(minTopY, Math.min(maxTopY, topY));
  return { x: Math.round(nx), topY: Math.round(nTopY) };
}

var maskImageCache = {};
function makeRoundedMaskImage(w, h, r) {
  var key = w + "x" + h + "x" + r;
  if (maskImageCache[key]) return maskImageCache[key];
  var img = $.NSImage.alloc.initWithSize($.NSMakeSize(w, h));
  img.lockFocus;
  $.NSColor.clearColor.set;
  $.NSRectFill($.NSMakeRect(0, 0, w, h));
  $.NSColor.blackColor.set;
  var bp = $.NSBezierPath.bezierPathWithRoundedRectXRadiusYRadius($.NSMakeRect(0, 0, w, h), r, r);
  bp.fill;
  img.unlockFocus;
  maskImageCache[key] = img;
  return img;
}

function resolveGlassMode(mode) {
  if (mode === "light" || mode === "dark") return mode;
  try {
    var style = $.NSUserDefaults.standardUserDefaults.stringForKey($("AppleInterfaceStyle"));
    if (style && !style.isNil() && /dark/i.test(ObjC.unwrap(style))) return "dark";
    return "light";
  } catch (e) {
    return "dark";
  }
}

function fmtTok(n) {
  var v = Number(n || 0);
  if (v >= 1000000) return (v / 1000000).toFixed(2) + "M";
  if (v >= 1000) return (v / 1000).toFixed(1) + "k";
  return String(Math.round(v));
}

function fmtUsd(n) {
  var v = Number(n || 0);
  if (!isFinite(v) || v <= 0) return "$0.00";
  if (v < 0.01) return "$" + v.toFixed(3);
  if (v < 100) return "$" + v.toFixed(2);
  return "$" + v.toFixed(1);
}

function fmtSec(sec) {
  var s = Math.max(0, Math.round(Number(sec || 0)));
  if (s <= 0) return dict().cold;
  var m = Math.floor(s / 60);
  var r = s % 60;
  return m > 0 ? m + "m" + (r < 10 ? "0" : "") + r + "s" : r + "s";
}

function httpRequestJson(method, pathSuffix, bodyObj, timeoutSec) {
  if (!BRIDGE_URL) return null;
  try {
    var timeout = typeof timeoutSec === "number" && timeoutSec > 0 ? timeoutSec : 0.5;
    var url = $.NSURL.URLWithString($(BRIDGE_URL + pathSuffix));
    var req = $.NSMutableURLRequest.requestWithURLCachePolicyTimeoutInterval(
      url,
      $.NSURLRequestReloadIgnoringLocalCacheData,
      timeout
    );
    req.setHTTPMethod($(method));
    req.setValueForHTTPHeaderField($(BRIDGE_TOKEN), $("X-Pulse-Token"));
    if (bodyObj !== undefined && bodyObj !== null) {
      req.setValueForHTTPHeaderField($("application/json"), $("Content-Type"));
      var bodyStr = $(JSON.stringify(bodyObj));
      req.setHTTPBody(bodyStr.dataUsingEncoding($.NSUTF8StringEncoding));
    }
    var respRef = Ref();
    var errRef = Ref();
    var data = $.NSURLConnection.sendSynchronousRequestReturningResponseError(req, respRef, errRef);
    if (!data || data.isNil()) return null;
    var text = $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding);
    if (!text || text.isNil()) return null;
    return JSON.parse(ObjC.unwrap(text));
  } catch (e) {
    return null;
  }
}

// State
var savedPos = readJsonFile(POS_PATH);
var initScreen = getFallbackScreen();
var initVf = initScreen ? initScreen.visibleFrame : $.NSMakeRect(0, 0, 1440, 900);
var currentX = savedPos && typeof savedPos.x === "number" ? savedPos.x : Math.round(initVf.origin.x + (initVf.size.width - WIDTH) / 2);
var currentTopY = savedPos && typeof savedPos.topY === "number" ? savedPos.topY : Math.round(initVf.origin.y + initVf.size.height - 10);
var currentH = COLLAPSED_H;
var currentR = COLLAPSED_R;
var clampedInit = clampOrigin(currentX, currentTopY, WIDTH, currentH);
currentX = clampedInit.x;
currentTopY = clampedInit.topY;

var activeTheme = resolveGlassMode(THEME_MODE);
var latestStatus = null;
var visibleSessions = [];
var chipHitRects = [];
var isExpanded = false;
var isMenuOpen = false;
var isDragging = false;
var isHiddenByHost = false;
var dragStartMouseX = 0;
var dragStartMouseY = 0;
var dragStartWinX = 0;
var dragStartTopY = 0;
var mouseDownChipConvId = "";
var collapseTimer = null;
var pollTimer = null;
var currentPollInterval = 0;
var lastRenderKey = "";
var lastBaseRenderKey = "";
var lastTtlText = "";
var lastSavedPosKey = currentX + "," + currentTopY;
var detailDirty = false;
var pendingDetail = null;

var app = $.NSApplication.sharedApplication;
app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);

// Non-activating borderless floating NSPanel
var styleMask = $.NSWindowStyleMaskBorderless | $.NSWindowStyleMaskNonactivatingPanel;
var initRect = $.NSMakeRect(currentX, currentTopY - currentH, WIDTH, currentH);
var panel = $.NSPanel.alloc.initWithContentRectStyleMaskBackingDefer(
  initRect,
  styleMask,
  $.NSBackingStoreBuffered,
  false
);
panel.setLevel($.NSFloatingWindowLevel);
panel.setOpaque(false);
panel.setBackgroundColor($.NSColor.clearColor);
panel.setHasShadow(true);
panel.setHidesOnDeactivate(false);
panel.setFloatingPanel(true);
panel.setAcceptsMouseMovedEvents(true);
panel.setMovableByWindowBackground(false);
panel.setCollectionBehavior(
  $.NSWindowCollectionBehaviorCanJoinAllSpaces |
    $.NSWindowCollectionBehaviorFullScreenAuxiliary |
    $.NSWindowCollectionBehaviorStationary
);

var contentRect = $.NSMakeRect(0, 0, WIDTH, currentH);
var effectView = $.NSVisualEffectView.alloc.initWithFrame(contentRect);
effectView.setBlendingMode(0); // NSVisualEffectBlendingModeBehindWindow
effectView.setState(1); // NSVisualEffectStateActive
effectView.setWantsLayer(true);

function makeLabel(font, align, truncate) {
  var tf = $.NSTextField.alloc.initWithFrame($.NSMakeRect(0, 0, 40, 16));
  tf.setEditable(false);
  tf.setSelectable(false);
  tf.setBezeled(false);
  tf.setBordered(false);
  tf.setDrawsBackground(false);
  tf.setFont(font);
  tf.setUsesSingleLineMode(true);
  tf.setLineBreakMode(truncate ? 4 : 2); // 4=TruncatingTail, 2=Clipping
  if (align !== undefined) tf.setAlignment(align);
  return tf;
}

// Pure AppKit NSBoxCustom avoids CGColor bridge issues on ARM64e PAC
function makeBox(frame, radius, borderWidth) {
  var box = $.NSBox.alloc.initWithFrame(frame);
  box.setBoxType($.NSBoxCustom);
  box.setTitlePosition($.NSNoTitle);
  box.setContentViewMargins($.NSMakeSize(0, 0));
  box.setTransparent(false);
  box.setCornerRadius(radius || 0);
  if (borderWidth && borderWidth > 0) {
    box.setBorderType($.NSLineBorder);
    box.setBorderWidth(borderWidth);
  } else {
    box.setBorderType($.NSNoBorder);
    box.setBorderWidth(0);
  }
  box.setFillColor($.NSColor.clearColor);
  box.setBorderColor($.NSColor.clearColor);
  return box;
}

function measureFieldWidth(field) {
  var sz = field.cell.cellSize;
  return Math.ceil(sz.width);
}

ObjC.registerSubclass({
  name: "PulseFlippedView",
  superclass: "NSView",
  methods: {
    "isFlipped": {
      types: ["bool", []],
      implementation: function () {
        return true;
      }
    }
  }
});

// Custom flipped root view handling native hover tracking, drag, chip clicks, and context menu
ObjC.registerSubclass({
  name: "PulseIslandRootView",
  superclass: "NSView",
  methods: {
    "isFlipped": {
      types: ["bool", []],
      implementation: function () {
        return true;
      }
    },
    "acceptsFirstMouse:": {
      types: ["bool", ["id"]],
      implementation: function () {
        return true;
      }
    },
    "mouseEntered:": {
      types: ["void", ["id"]],
      implementation: function () {
        if (isDragging || isHiddenByHost) return;
        cancelCollapseTimer();
        if (!isExpanded) {
          isExpanded = true;
          updateDesiredSize();
        }
      }
    },
    "mouseExited:": {
      types: ["void", ["id"]],
      implementation: function () {
        if (isDragging || isMenuOpen) return;
        scheduleCollapseCheck();
      }
    },
    "mouseDown:": {
      types: ["void", ["id"]],
      implementation: function (event) {
        var pt = this.convertPointFromView(event.locationInWindow, $());
        mouseDownChipConvId = findChipConvAtPoint(pt.x, pt.y);
        if (mouseDownChipConvId) {
          isDragging = false;
          return;
        }
        var loc = $.NSEvent.mouseLocation;
        isDragging = true;
        dragStartMouseX = loc.x;
        dragStartMouseY = loc.y;
        dragStartWinX = currentX;
        dragStartTopY = currentTopY;
      }
    },
    "mouseDragged:": {
      types: ["void", ["id"]],
      implementation: function () {
        if (!isDragging) return;
        var loc = $.NSEvent.mouseLocation;
        var dx = loc.x - dragStartMouseX;
        var dy = loc.y - dragStartMouseY;
        var pos = clampOrigin(dragStartWinX + dx, dragStartTopY + dy, WIDTH, currentH);
        currentX = pos.x;
        currentTopY = pos.topY;
        panel.setFrameOrigin($.NSMakePoint(currentX, currentTopY - currentH));
      }
    },
    "mouseUp:": {
      types: ["void", ["id"]],
      implementation: function (event) {
        if (mouseDownChipConvId) {
          var pt = this.convertPointFromView(event.locationInWindow, $());
          var hitId = findChipConvAtPoint(pt.x, pt.y);
          var targetId = mouseDownChipConvId;
          mouseDownChipConvId = "";
          if (hitId && hitId === targetId && (!latestStatus || targetId !== latestStatus.conversationId)) {
            sendAction({ action: "selectConversation", conversationId: targetId });
          }
          return;
        }
        if (isDragging) {
          isDragging = false;
          var posKey = currentX + "," + currentTopY;
          if (posKey !== lastSavedPosKey) {
            lastSavedPosKey = posKey;
            writeJsonFile(POS_PATH, { x: currentX, topY: currentTopY });
          }
          scheduleCollapseCheck();
        }
      }
    },
    "rightMouseDown:": {
      types: ["void", ["id"]],
      implementation: function (event) {
        cancelCollapseTimer();
        isMenuOpen = true;
        var menu = buildContextMenu();
        $.NSMenu.popUpContextMenuWithEventForView(menu, event, this);
        isMenuOpen = false;
        scheduleCollapseCheck();
      }
    }
  }
});

var rootView = $.PulseIslandRootView.alloc.initWithFrame(contentRect);
rootView.setAutoresizingMask($.NSViewWidthSizable | $.NSViewHeightSizable);
effectView.addSubview(rootView);
panel.setContentView(effectView);

// Frosted glass tint & crisp border box behind all content
var bgBox = makeBox(contentRect, currentR, 1.0);
bgBox.setAutoresizingMask($.NSViewWidthSizable | $.NSViewHeightSizable);
rootView.addSubview(bgBox);

// Native hover tracking area (zero CPU when idle)
var trackingOpts =
  $.NSTrackingMouseEnteredAndExited |
  $.NSTrackingActiveAlways |
  $.NSTrackingInVisibleRect;
var trackingArea = $.NSTrackingArea.alloc.initWithRectOptionsOwnerUserInfo(
  contentRect,
  trackingOpts,
  rootView,
  $()
);
rootView.addTrackingArea(trackingArea);
retainedObjects.push(trackingArea);

// Compact bar subviews (y = 0..34)
var dotGlow = $.NSImageView.alloc.initWithFrame($.NSMakeRect(6, 8.5, 17, 17));
dotGlow.setImageScaling($.NSImageScaleAxesIndependently);
rootView.addSubview(dotGlow);

var dotView = makeBox($.NSMakeRect(11, 13.5, 7, 7), 3.5, 0);
rootView.addSubview(dotView);

var ctxField = makeLabel(FONTS.ctx, ALIGN_LEFT, false);
ctxField.setStringValue($("0"));
rootView.addSubview(ctxField);

var pctPill = makeBox($.NSMakeRect(60, 8, 34, 18), 9, 0);
var pctField = makeLabel(FONTS.pct, ALIGN_CENTER, false);
pctField.setStringValue($("0%"));
rootView.addSubview(pctPill);
rootView.addSubview(pctField);

var hitField = makeLabel(FONTS.hit, ALIGN_RIGHT, false);
hitField.setStringValue($("--"));
rootView.addSubview(hitField);

var ttlPill = makeBox($.NSMakeRect(220, 8, 46, 18), 9, 0);
var ttlField = makeLabel(FONTS.ttl, ALIGN_CENTER, false);
ttlField.setStringValue($(dict().idle));
rootView.addSubview(ttlPill);
rootView.addSubview(ttlField);

// Detail container (y = 34..138, hidden when collapsed)
var detailView = $.PulseFlippedView.alloc.initWithFrame($.NSMakeRect(0, 34, WIDTH, EXPANDED_SESS_H - 34));
detailView.setHidden(true);
rootView.addSubview(detailView);

var topDivider = makeBox($.NSMakeRect(1, 0, WIDTH - 2, 1), 0, 0);
detailView.addSubview(topDivider);

var titleField = makeLabel(FONTS.title, ALIGN_LEFT, true);
titleField.setStringValue($("agy-pulse"));
detailView.addSubview(titleField);

var costPill = makeBox($.NSMakeRect(212, 8, 54, 17), 8.5, 0);
var costField = makeLabel(FONTS.cost, ALIGN_CENTER, false);
costField.setStringValue($("≈ $0.00"));
detailView.addSubview(costPill);
detailView.addSubview(costField);

var barTrack = makeBox($.NSMakeRect(12, 32, WIDTH - 24, 3), 1.5, 0);
var barFill = makeBox($.NSMakeRect(12, 32, 0, 3), 1.5, 0);
detailView.addSubview(barTrack);
detailView.addSubview(barFill);

var turnField = makeLabel(FONTS.turn, ALIGN_LEFT, true);
turnField.setStringValue($(dict().waiting));
detailView.addSubview(turnField);

var savedField = makeLabel(FONTS.saved, ALIGN_RIGHT, false);
savedField.setStringValue($(dict().savedFmt("$0.00")));
detailView.addSubview(savedField);

var sessDivider = makeBox($.NSMakeRect(12, 63, WIDTH - 24, 1), 0, 0);
sessDivider.setHidden(true);
detailView.addSubview(sessDivider);

// Up to 3 reusable session switcher chips
var sessChips = [];
for (var ci = 0; ci < 3; ci++) {
  var chipBox = makeBox($.NSMakeRect(12, 70, 80, 22), 6, 1.0);
  chipBox.setHidden(true);
  var cName = makeLabel(FONTS.chipName, ALIGN_LEFT, true);
  cName.setHidden(true);
  var cPct = makeLabel(FONTS.chipPct, ALIGN_RIGHT, false);
  cPct.setHidden(true);
  detailView.addSubview(chipBox);
  detailView.addSubview(cName);
  detailView.addSubview(cPct);
  sessChips.push({ box: chipBox, name: cName, pct: cPct });
}

function findChipConvAtPoint(x, y) {
  if (!isExpanded || chipHitRects.length === 0) return "";
  for (var i = 0; i < chipHitRects.length; i++) {
    var r = chipHitRects[i];
    if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) {
      return r.conversationId;
    }
  }
  return "";
}

function applyRoundedGeometry(w, h, r) {
  currentMaskImage = makeRoundedMaskImage(w, h, r);
  effectView.setMaskImage(currentMaskImage);
  bgBox.setCornerRadius(r);
  panel.invalidateShadow;
}

function applyGlassTheme(mode) {
  activeTheme = resolveGlassMode(mode || "dark");
  var pal = PALETTES[activeTheme] || PALETTES.dark;
  try {
    if (activeTheme === "light") {
      effectView.setMaterial(6); // Popover light glass
      effectView.setAppearance($.NSAppearance.appearanceNamed($.NSAppearanceNameVibrantLight));
    } else {
      effectView.setMaterial(13); // HUD dark obsidian glass
      effectView.setAppearance($.NSAppearance.appearanceNamed($.NSAppearanceNameVibrantDark));
    }
  } catch (e) {}
  bgBox.setFillColor(pal.pillBg);
  bgBox.setBorderColor(pal.border);
  topDivider.setFillColor(pal.divider);
  sessDivider.setFillColor(pal.divider);
  ctxField.setTextColor(pal.text);
  pctPill.setFillColor(pal.mutedSoft);
  pctField.setTextColor(pal.text);
  titleField.setTextColor(pal.text);
  costPill.setFillColor(pal.mutedSoft);
  costField.setTextColor(pal.textSub);
  barTrack.setFillColor(pal.trackBg);
  turnField.setTextColor(pal.textSub);
  savedField.setTextColor(pal.jade);
}

function resizePanel(targetH, cornerRadius) {
  var h = Math.max(COLLAPSED_H, Math.round(targetH));
  var r = typeof cornerRadius === "number" ? cornerRadius : COLLAPSED_R;
  detailView.setHidden(h <= COLLAPSED_H);
  if (h === currentH && r === currentR) return;
  currentH = h;
  currentR = r;
  var pos = clampOrigin(currentX, currentTopY, WIDTH, currentH);
  currentX = pos.x;
  currentTopY = pos.topY;
  var frame = $.NSMakeRect(currentX, currentTopY - currentH, WIDTH, currentH);
  panel.setFrameDisplayAnimate(frame, true, false);
  var inner = $.NSMakeRect(0, 0, WIDTH, currentH);
  effectView.setFrame(inner);
  rootView.setFrame(inner);
  bgBox.setFrame(inner);
  applyRoundedGeometry(WIDTH, currentH, currentR);
}

function flushDetailView() {
  if (!pendingDetail) return;
  detailDirty = false;
  var d = pendingDetail;
  titleField.setStringValue($(d.titleText));
  costField.setStringValue($(d.costText));
  barFill.setFillColor(d.wmColor);
  turnField.setStringValue($(d.turnText));
  savedField.setStringValue($(d.savedText));
  layoutDetailRows(d.st.usagePct);
  layoutSessionChips(d.st, d.pal);
}

function updateDesiredSize() {
  if (isExpanded) {
    if (detailDirty) flushDetailView();
    var targetH = visibleSessions.length >= 2 ? EXPANDED_SESS_H : EXPANDED_BASE_H;
    resizePanel(targetH, EXPANDED_R);
  } else {
    resizePanel(COLLAPSED_H, COLLAPSED_R);
  }
}

function layoutCompactBar() {
  var ctxW = Math.max(16, measureFieldWidth(ctxField) + 2);
  ctxField.setFrame($.NSMakeRect(24, 9.5, ctxW, 15));

  var pctW = Math.max(30, measureFieldWidth(pctField) + 10);
  var pctX = 24 + ctxW + 6;
  pctPill.setFrame($.NSMakeRect(pctX, 8, pctW, 18));
  pctField.setFrame($.NSMakeRect(pctX, 11.2, pctW, 13));

  var ttlW = Math.max(36, measureFieldWidth(ttlField) + 12);
  var ttlX = WIDTH - 11 - ttlW;
  ttlPill.setFrame($.NSMakeRect(ttlX, 8, ttlW, 18));
  ttlField.setFrame($.NSMakeRect(ttlX, 11.2, ttlW, 13));

  var hitW = Math.max(26, measureFieldWidth(hitField) + 4);
  hitField.setFrame($.NSMakeRect(ttlX - 6 - hitW, 10, hitW, 14));
}

function layoutDetailRows(usagePct) {
  var costW = Math.max(46, measureFieldWidth(costField) + 10);
  var costX = WIDTH - 12 - costW;
  costPill.setFrame($.NSMakeRect(costX, 8, costW, 17));
  costField.setFrame($.NSMakeRect(costX, 10.5, costW, 13));

  var titleW = Math.max(60, costX - 12 - 5);
  titleField.setFrame($.NSMakeRect(12, 9.5, titleW, 15));

  var trackW = WIDTH - 24;
  var pctClamped = Math.max(0, Math.min(100, Number(usagePct || 0)));
  var fillW = pctClamped > 0 ? Math.max(3, Math.round((trackW * pctClamped) / 100)) : 0;
  barFill.setFrame($.NSMakeRect(12, 32, fillW, 3));

  var savedW = Math.max(44, measureFieldWidth(savedField) + 4);
  var savedX = WIDTH - 12 - savedW;
  savedField.setFrame($.NSMakeRect(savedX, 42, savedW, 14));
  turnField.setFrame($.NSMakeRect(12, 42, Math.max(60, savedX - 12 - 8), 14));
}

function layoutSessionChips(st, pal) {
  chipHitRects = [];
  var count = visibleSessions.length;
  var show = count >= 2;
  sessDivider.setHidden(!show);
  if (!show) {
    for (var i = 0; i < 3; i++) {
      sessChips[i].box.setHidden(true);
      sessChips[i].name.setHidden(true);
      sessChips[i].pct.setHidden(true);
    }
    return;
  }
  var wsCounts = {};
  for (var w = 0; w < count; w++) {
    var wn = visibleSessions[w] && visibleSessions[w].workspaceName ? String(visibleSessions[w].workspaceName) : "";
    if (wn) wsCounts[wn] = (wsCounts[wn] || 0) + 1;
  }
  var rawBases = [];
  var rawDupWs = [];
  var rawBaseCounts = {};
  for (var r = 0; r < count; r++) {
    var s = visibleSessions[r];
    var dupWs = Boolean(s.workspaceName && wsCounts[s.workspaceName] > 1 && s.title);
    var rBase = dupWs ? s.title : (s.workspaceName || s.title || String(s.conversationId || "").slice(0, 6));
    rawBases.push(rBase);
    rawDupWs.push(dupWs);
    rawBaseCounts[rBase] = (rawBaseCounts[rBase] || 0) + 1;
  }
  var baseLabels = [];
  var labelCounts = {};
  for (var b = 0; b < count; b++) {
    var bs = visibleSessions[b];
    var bBase = rawBases[b];
    var bLabeled = bs.isFork && (rawDupWs[b] || rawBaseCounts[bBase] > 1) ? "[fork] " + bBase : bBase;
    baseLabels.push(bLabeled);
    labelCounts[bLabeled] = (labelCounts[bLabeled] || 0) + 1;
  }
  var gap = 4;
  var totalW = WIDTH - 24;
  var chipW = Math.floor((totalW - gap * (count - 1)) / count);
  for (var j = 0; j < 3; j++) {
    var chip = sessChips[j];
    if (j >= count) {
      chip.box.setHidden(true);
      chip.name.setHidden(true);
      chip.pct.setHidden(true);
      continue;
    }
    var s = visibleSessions[j];
    var isCur = s.conversationId === st.conversationId;
    var label = baseLabels[j];
    if (labelCounts[label] > 1) {
      var shortId = String(s.conversationId || "").slice(0, 4);
      if (shortId) label = label + " #" + shortId;
    }
    var pctPrefix = s.windowExceeded && s.windowEstimated ? "~" : "";
    var pctStr = pctPrefix + Math.round(s.usagePct || 0) + "%";
    var x = 12 + j * (chipW + gap);
    var y = 70;
    chip.box.setFrame($.NSMakeRect(x, y, chipW, 22));
    chip.box.setHidden(false);
    chip.box.setFillColor(isCur ? pal.jadeSoft : pal.chipBg);
    chip.box.setBorderColor(isCur ? pal.jade : pal.divider);

    chip.pct.setHidden(false);
    chip.pct.setTextColor(isCur ? pal.jade : pal.muted);
    chip.pct.setStringValue($(pctStr));
    var pctW = Math.max(20, measureFieldWidth(chip.pct));
    var nameW = Math.max(14, chipW - 10 - pctW - 2);
    chip.name.setHidden(false);
    chip.name.setFont(isCur ? FONTS.chipNameActive : FONTS.chipName);
    chip.name.setTextColor(isCur ? pal.jade : pal.textSub);
    chip.name.setStringValue($(label));
    chip.name.setFrame($.NSMakeRect(x + 5, y + 4.8, nameW, 13));
    chip.pct.setFrame($.NSMakeRect(x + chipW - 5 - pctW, y + 4.8, pctW, 13));

    chipHitRects.push({
      x: x,
      y: 34 + y,
      w: chipW,
      h: 22,
      conversationId: s.conversationId
    });
  }
}

function applyStatus(st) {
  if (!st) return;
  latestStatus = st;
  if (st.locale === "en" || st.locale === "zh") {
    LOCALE = st.locale;
  }
  if (st.island && typeof st.island.hostOnly === "boolean") {
    HOST_ONLY = st.island.hostOnly;
  }

  var nextTheme = resolveGlassMode(st.themeMode || "dark");
  if (nextTheme !== activeTheme) {
    applyGlassTheme(nextTheme);
    lastRenderKey = "";
    lastBaseRenderKey = "";
    lastTtlText = "";
  }
  var pal = PALETTES[activeTheme] || PALETTES.dark;
  var d = dict();

  var sessList = Array.isArray(st.recentSessions) ? st.recentSessions.slice(0, 3) : [];
  var prevSessCount = visibleSessions.length;
  visibleSessions = sessList.length >= 2 ? sessList : [];
  if (isExpanded && (prevSessCount >= 2) !== (visibleSessions.length >= 2)) {
    updateDesiredSize();
  }

  var isCold = Number(st.turnCount || 0) <= 0 || st.ttlStatus === "expired" || st.ttlStatus === "cold";
  var hasSample = st.hasCacheSample !== undefined ? Boolean(st.hasCacheSample) : Number(st.turnCount || 0) > 0;
  var weightedHit = Number(st.weightedHitRate || 0);

  var ctxText = fmtTok(st.currentContextTokens);
  var pctVal = Math.round(Number(st.usagePct || 0));
  var pctPrefix = st.windowExceeded && st.windowEstimated ? "~" : "";
  var pctText = pctPrefix + pctVal + "%";
  var hitText = Number(st.turnCount || 0) > 0 && hasSample ? Math.round(weightedHit * 100) + "%" : "--";
  var ttlText = Number(st.turnCount || 0) > 0 ? fmtSec(st.ttlRemainingSec) : d.idle;
  var isForkTitle = Boolean(st.forkedFromConversationId);
  var taggedTitle = st.title ? (isForkTitle ? "[fork] " + st.title : st.title) : "";
  var titleText = st.workspaceName && taggedTitle
    ? st.workspaceName + " / " + taggedTitle
    : (taggedTitle || (isForkTitle && st.workspaceName ? st.workspaceName + " / [fork]" : st.workspaceName) || "agy-pulse");
  var spentUsd = Number(st.cost && st.cost.spentUsd ? st.cost.spentUsd : 0);
  var savedUsd = Number(st.cost && st.cost.savedTotalUsd ? st.cost.savedTotalUsd : 0);
  var costText = "≈ " + fmtUsd(spentUsd);
  var turnText = Number(st.turnCount || 0) > 0
    ? d.turnFmt(fmtTok(st.lastTurnCachedTokens), fmtTok(st.lastTurnUncachedTokens))
    : d.waiting;
  var savedRaw = savedUsd > 0
    ? fmtUsd(savedUsd)
    : fmtTok(st.savings && st.savings.session ? st.savings.session.estSavedTokens : 0);
  var savedText = d.savedFmt(savedRaw);
  var weightedPrefix = Number(st.weightedPrefixReuseRate || 0);
  var effHit = Math.max(weightedHit, weightedPrefix);
  var hitToneKey = typeof st.hitTone === "string" && st.hitTone
    ? st.hitTone
    : (Number(st.turnCount || 0) <= 0 || !hasSample || effHit < 0.7)
      ? "muted"
      : effHit < 0.85
        ? "amber"
        : "jade";
  var rawDotTone = typeof st.dotTone === "string"
    ? st.dotTone
    : st.watermark === "critical"
      ? "critical"
      : (st.watermark === "warn" || st.ttlStatus === "expiring")
        ? "warn"
        : isCold
          ? "muted"
          : "";
  var dotToneKey = rawDotTone === "critical"
    ? "high"
    : rawDotTone === "warn"
      ? "amber"
      : rawDotTone === "muted"
        ? "muted"
        : "jade";

  var sessKey = visibleSessions.map(function (s) {
    return (s.conversationId || "") + ":" + Math.round(s.usagePct || 0) + ":" + (s.windowExceeded && s.windowEstimated ? 1 : 0) + ":" + (s.workspaceName || "") + ":" + (s.title || "") + ":" + (s.isFork ? 1 : 0);
  }).join("|");
  var baseRenderKey = [
    activeTheme, LOCALE, st.conversationId || "", st.watermark || "", st.ttlStatus || "",
    isCold ? 1 : 0, hasSample ? 1 : 0, hitToneKey, dotToneKey, ctxText, pctText, hitText,
    titleText, costText, turnText, savedText, sessKey
  ].join("\t");
  var renderKey = baseRenderKey + "\t" + ttlText;
  if (renderKey === lastRenderKey) return;
  lastRenderKey = renderKey;

  // Lightweight fast-path when only the TTL countdown ticked: skip glow/dot/label/detail re-renders
  if (baseRenderKey === lastBaseRenderKey && lastBaseRenderKey !== "") {
    var prevTtlLen = lastTtlText.length;
    lastTtlText = ttlText;
    ttlField.setStringValue($(ttlText));
    if (ttlText.length !== prevTtlLen) {
      layoutCompactBar();
    }
    return;
  }
  lastBaseRenderKey = baseRenderKey;
  lastTtlText = ttlText;

  var wmColor = st.watermark === "critical" ? pal.high : st.watermark === "warn" ? pal.amber : pal.jade;
  var dotColor = dotToneKey === "high"
    ? pal.high
    : dotToneKey === "amber"
      ? pal.amber
      : dotToneKey === "muted"
        ? pal.muted
        : pal.jade;
  var glowRgb = dotToneKey === "high"
    ? pal.highGlowRgb
    : dotToneKey === "amber"
      ? pal.amberGlowRgb
      : dotToneKey === "jade"
        ? pal.jadeGlowRgb
        : null;
  var hitColor = hitToneKey === "jade"
    ? pal.jade
    : hitToneKey === "amber"
      ? pal.amber
      : pal.muted;
  var ttlFg = isCold ? pal.muted : st.ttlStatus === "expiring" ? pal.amber : pal.jade;
  var ttlBg = isCold ? pal.mutedSoft : st.ttlStatus === "expiring" ? pal.amberSoft : pal.jadeSoft;

  if (glowRgb) {
    dotGlow.setImage(getGlowImage(activeTheme, dotToneKey, glowRgb, pal.glowAlpha));
    dotGlow.setHidden(false);
  } else {
    dotGlow.setHidden(true);
  }
  dotView.setFillColor(dotColor);

  ctxField.setStringValue($(ctxText));
  pctField.setStringValue($(pctText));
  hitField.setStringValue($(hitText));
  hitField.setTextColor(hitColor);
  ttlField.setStringValue($(ttlText));
  ttlField.setTextColor(ttlFg);
  ttlPill.setFillColor(ttlBg);
  layoutCompactBar();

  pendingDetail = {
    st: st,
    pal: pal,
    wmColor: wmColor,
    titleText: titleText,
    costText: costText,
    turnText: turnText,
    savedText: savedText
  };
  if (isExpanded) {
    flushDetailView();
  } else {
    detailDirty = true;
  }
}

function sendAction(payload) {
  var data = httpRequestJson("POST", "/api/island", payload);
  if (data && data.status) {
    applyStatus(data.status);
  }
}

function syncConfigHostOnlyIfChanged() {
  try {
    var attrs = fm.attributesOfItemAtPathError($(CFG_PATH), $());
    if (!attrs || attrs.isNil()) return;
    var mod = attrs.fileModificationDate;
    var ms = mod && !mod.isNil() ? Math.floor(mod.timeIntervalSince1970 * 1000) : 0;
    if (ms && ms !== lastCfgMtime) {
      lastCfgMtime = ms;
      var cfg = readJsonFile(CFG_PATH);
      if (cfg && typeof cfg.islandHostOnly === "boolean") {
        HOST_ONLY = cfg.islandHostOnly;
      }
    }
  } catch (e) {}
}

function pollNow() {
  if (PARENT_PID > 1 && !isPidAlive(PARENT_PID)) {
    removeLock();
    app.terminate($());
    return;
  }
  if (isDragging || isMenuOpen) return;
  if (isHiddenByHost) syncConfigHostOnlyIfChanged();
  var didFetch = syncHostVisibility();
  if (isHiddenByHost || didFetch) return;
  var st = httpRequestJson("GET", "/api/status", null);
  if (st) applyStatus(st);
}

function isAntigravityFrontmost() {
  if (!HOST_ONLY) return true;
  var front = $.NSWorkspace.sharedWorkspace.frontmostApplication;
  if (!front || front.isNil()) return true;
  var name = front.localizedName && !front.localizedName.isNil() ? ObjC.unwrap(front.localizedName) : "";
  var bid = front.bundleIdentifier && !front.bundleIdentifier.isNil() ? ObjC.unwrap(front.bundleIdentifier) : "";
  if (front.processIdentifier === myPid) return true;
  return /antigravity/i.test(name) || /antigravity/i.test(bid);
}

function reschedulePollTimer(intervalSec) {
  if (pollTimer && currentPollInterval === intervalSec) return;
  if (pollTimer) {
    try { pollTimer.invalidate; } catch (e) {}
    pollTimer = null;
  }
  currentPollInterval = intervalSec;
  pollTimer = $.NSTimer.scheduledTimerWithTimeIntervalTargetSelectorUserInfoRepeats(
    intervalSec,
    controller,
    "onPollTick:",
    $(),
    true
  );
  try { pollTimer.setTolerance(intervalSec * 0.25); } catch (e) {}
}

function syncHostVisibility() {
  var shouldShow = isAntigravityFrontmost();
  if (shouldShow && isHiddenByHost) {
    isHiddenByHost = false;
    panel.orderFrontRegardless;
    reschedulePollTimer(POLL_VISIBLE_SEC);
    var st = httpRequestJson("GET", "/api/status", null);
    if (st) applyStatus(st);
    return true;
  } else if (!shouldShow && !isHiddenByHost) {
    isHiddenByHost = true;
    cancelCollapseTimer();
    isExpanded = false;
    updateDesiredSize();
    panel.orderOut($());
    reschedulePollTimer(POLL_HIDDEN_SEC);
  }
  return false;
}

function cancelCollapseTimer() {
  if (collapseTimer) {
    try { collapseTimer.invalidate; } catch (e) {}
    collapseTimer = null;
  }
}

function scheduleCollapseCheck() {
  cancelCollapseTimer();
  collapseTimer = $.NSTimer.scheduledTimerWithTimeIntervalTargetSelectorUserInfoRepeats(
    0.16,
    controller,
    "onCollapseCheck:",
    $(),
    false
  );
}

// Native context menu builder & dispatcher
function addMenuItem(menu, title, actionObj, checked) {
  var item = $.NSMenuItem.alloc.initWithTitleActionKeyEquivalent($(title), "onMenuAction:", $(""));
  item.setTarget(controller);
  item.setRepresentedObject($(JSON.stringify(actionObj)));
  if (checked) item.setState(1);
  menu.addItem(item);
}

function buildContextMenu() {
  var menu = $.NSMenu.alloc.initWithTitle($("agy-pulse"));
  var d = dict();
  var st = latestStatus || {};
  if (visibleSessions.length >= 2) {
    var menuLabels = [];
    var menuCounts = {};
    for (var mi = 0; mi < visibleSessions.length; mi++) {
      var ms = visibleSessions[mi];
      var mTitle = ms.title ? (ms.isFork ? "[fork] " + ms.title : ms.title) : "";
      var mLabel = ms.workspaceName && mTitle
        ? ms.workspaceName + " / " + mTitle
        : (mTitle || (ms.isFork && ms.workspaceName ? ms.workspaceName + " / [fork]" : ms.workspaceName) || String(ms.conversationId || "").slice(0, 8));
      menuLabels.push(mLabel);
      menuCounts[mLabel] = (menuCounts[mLabel] || 0) + 1;
    }
    for (var i = 0; i < visibleSessions.length; i++) {
      var s = visibleSessions[i];
      var isCur = s.conversationId === st.conversationId;
      var label = menuLabels[i];
      if (menuCounts[label] > 1) {
        var cidShort = String(s.conversationId || "").slice(0, 6);
        if (cidShort) label = label + " [" + cidShort + "]";
      }
      var itemPctPrefix = s.windowExceeded && s.windowEstimated ? "~" : "";
      addMenuItem(
        menu,
        label + " (" + itemPctPrefix + Math.round(s.usagePct || 0) + "%)",
        { action: "selectConversation", conversationId: s.conversationId },
        isCur
      );
    }
    menu.addItem($.NSMenuItem.separatorItem);
  }
  var hostOn = st.island ? Boolean(st.island.hostOnly) : HOST_ONLY;
  var autoOn = st.island ? Boolean(st.island.autoLaunch) : true;
  addMenuItem(menu, d.mHost(hostOn), { action: "setHostOnly", value: !hostOn }, hostOn);
  addMenuItem(menu, d.mAuto(autoOn), { action: "setAutoLaunch", value: !autoOn }, autoOn);
  addMenuItem(
    menu,
    activeTheme === "dark" ? d.mThemeLight : d.mThemeDark,
    { action: "setTheme", value: activeTheme === "dark" ? "light" : "dark" },
    false
  );
  addMenuItem(menu, d.mLang, { action: "setLocale", value: LOCALE === "zh" ? "en" : "zh" }, false);
  menu.addItem($.NSMenuItem.separatorItem);
  addMenuItem(menu, d.mClose, { action: "close" }, false);
  return menu;
}

ObjC.registerSubclass({
  name: "PulseIslandController",
  superclass: "NSObject",
  methods: {
    "onPollTick:": {
      types: ["void", ["id"]],
      implementation: function () {
        pollNow();
      }
    },
    "onCollapseCheck:": {
      types: ["void", ["id"]],
      implementation: function () {
        collapseTimer = null;
        if (isDragging || isMenuOpen || !isExpanded) return;
        var pt = $.NSEvent.mouseLocation;
        var fr = panel.frame;
        var inside =
          pt.x >= fr.origin.x - 2 &&
          pt.x <= fr.origin.x + fr.size.width + 2 &&
          pt.y >= fr.origin.y - 2 &&
          pt.y <= fr.origin.y + fr.size.height + 2;
        if (!inside) {
          isExpanded = false;
          updateDesiredSize();
        }
      }
    },
    "onMenuAction:": {
      types: ["void", ["id"]],
      implementation: function (sender) {
        try {
          var raw = ObjC.unwrap(sender.representedObject);
          var payload = JSON.parse(raw);
          if (!payload || !payload.action) return;
          if (payload.action === "close") {
            httpRequestJson("POST", "/api/island", { action: "dismiss", selfDismiss: true }, 0.25);
            removeLock();
            app.terminate($());
            return;
          }
          if (payload.action === "setHostOnly") {
            HOST_ONLY = Boolean(payload.value);
          } else if (payload.action === "setTheme") {
            applyGlassTheme(String(payload.value || "dark"));
          } else if (payload.action === "setLocale") {
            LOCALE = payload.value === "zh" ? "zh" : "en";
          }
          sendAction(payload);
          syncHostVisibility();
        } catch (e) {}
      }
    },
    "onAppActivate:": {
      types: ["void", ["id"]],
      implementation: function () {
        syncHostVisibility();
      }
    },
    "onScreenChange:": {
      types: ["void", ["id"]],
      implementation: function () {
        var pos = clampOrigin(currentX, currentTopY, WIDTH, currentH);
        currentX = pos.x;
        currentTopY = pos.topY;
        panel.setFrameOrigin($.NSMakePoint(currentX, currentTopY - currentH));
      }
    },
    "onAppTerminate:": {
      types: ["void", ["id"]],
      implementation: function () {
        cancelCollapseTimer();
        if (pollTimer) {
          try { pollTimer.invalidate; } catch (e) {}
          pollTimer = null;
        }
        removeLock();
      }
    }
  }
});

var controller = $.PulseIslandController.alloc.init;
retainedObjects.push(controller);

applyGlassTheme(activeTheme);
applyRoundedGeometry(WIDTH, currentH, currentR);
layoutCompactBar();
layoutDetailRows(0);

$.NSWorkspace.sharedWorkspace.notificationCenter.addObserverSelectorNameObject(
  controller,
  "onAppActivate:",
  $.NSWorkspaceDidActivateApplicationNotification,
  $()
);
$.NSNotificationCenter.defaultCenter.addObserverSelectorNameObject(
  controller,
  "onScreenChange:",
  $.NSApplicationDidChangeScreenParametersNotification,
  $()
);
$.NSNotificationCenter.defaultCenter.addObserverSelectorNameObject(
  controller,
  "onAppTerminate:",
  $.NSApplicationWillTerminateNotification,
  $()
);

if (isAntigravityFrontmost()) {
  panel.orderFrontRegardless;
  reschedulePollTimer(POLL_VISIBLE_SEC);
  pollNow();
} else {
  isHiddenByHost = true;
  reschedulePollTimer(POLL_HIDDEN_SEC);
}

app.run;
