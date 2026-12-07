ObjC.import("Cocoa");
ObjC.import("WebKit");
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

if (!DATA_DIR) {
  DATA_DIR = ObjC.unwrap($.NSHomeDirectory()) + "/.agy-pulse";
}
var LOCK_PATH = DATA_DIR + "/island-mac.lock";
var POS_PATH = DATA_DIR + "/island-pos.json";

var WIDTH = 278;
var COLLAPSED_H = 34;
var COLLAPSED_R = 17;
var EXPANDED_H = 112;
var EXPANDED_R = 14;
var MENU_H = 192;
var MENU_R = 14;
var desiredExpandedH = EXPANDED_H;
var desiredMenuH = MENU_H;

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
  var app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
  if (app && !app.isNil()) return true;
  return false;
}

// Single-instance lock cleanup
ensureDataDir();
var myPid = $.NSProcessInfo.processInfo.processIdentifier;
var prevLock = readJsonFile(LOCK_PATH);
if (prevLock && prevLock.pid && prevLock.pid !== myPid && isPidAlive(prevLock.pid)) {
  try {
    var killTask = $.NSTask.alloc.init;
    killTask.launchPath = $("/bin/kill");
    killTask.arguments = $(["-TERM", String(prevLock.pid)]);
    killTask.launch;
    killTask.waitUntilExit;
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

/**
 * Draws an exact-size rounded-rect NSImage used by NSVisualEffectView.maskImage
 * so macOS WindowServer clips both behind-window backdrop blur and window shadow
 * cleanly to the pill silhouette (zero rectangular corner ghosts).
 */
function makeRoundedMaskImage(w, h, r) {
  var img = $.NSImage.alloc.initWithSize($.NSMakeSize(w, h));
  img.lockFocus;
  $.NSColor.clearColor.set;
  $.NSRectFill($.NSMakeRect(0, 0, w, h));
  $.NSColor.blackColor.set;
  var path = $.NSBezierPath.bezierPathWithRoundedRectXRadiusYRadius($.NSMakeRect(0, 0, w, h), r, r);
  path.fill;
  img.unlockFocus;
  return img;
}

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

// Native macOS NSVisualEffectView frosted glass container behind transparent WKWebView
var contentRect = $.NSMakeRect(0, 0, WIDTH, currentH);
var effectView = $.NSVisualEffectView.alloc.initWithFrame(contentRect);
effectView.setMaterial(13); // NSVisualEffectMaterialHUDWindow
effectView.setBlendingMode(0); // NSVisualEffectBlendingModeBehindWindow
effectView.setState(1); // NSVisualEffectStateActive
effectView.setWantsLayer(true);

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

function applyGlassTheme(mode) {
  THEME_MODE = resolveGlassMode(mode || "dark");
  try {
    if (THEME_MODE === "light") {
      effectView.setMaterial(6); // Popover light glass
      effectView.setAppearance($.NSAppearance.appearanceNamed($.NSAppearanceNameVibrantLight));
    } else {
      effectView.setMaterial(13); // HUD dark obsidian glass
      effectView.setAppearance($.NSAppearance.appearanceNamed($.NSAppearanceNameVibrantDark));
    }
  } catch (e) {}
}
applyGlassTheme(THEME_MODE);

var webConfig = $.WKWebViewConfiguration.alloc.init;
var userContentController = $.WKUserContentController.alloc.init;
webConfig.setUserContentController(userContentController);

var webView = $.WKWebView.alloc.initWithFrameConfiguration(contentRect, webConfig);
webView.setValueForKey($.NSNumber.numberWithBool(false), $("drawsBackground"));
webView.setWantsLayer(true);

function applyRoundedGeometry(w, h, r) {
  currentMaskImage = makeRoundedMaskImage(w, h, r);
  effectView.setMaskImage(currentMaskImage);
  effectView.layer.setCornerRadius(r);
  effectView.layer.setMasksToBounds(true);
  webView.layer.setCornerRadius(r);
  webView.layer.setMasksToBounds(true);
  try {
    if ($.kCACornerCurveContinuous) {
      effectView.layer.setCornerCurve($.kCACornerCurveContinuous);
      webView.layer.setCornerCurve($.kCACornerCurveContinuous);
    }
  } catch (e) {}
  panel.invalidateShadow;
}

effectView.addSubview(webView);
panel.setContentView(effectView);
applyRoundedGeometry(WIDTH, currentH, currentR);

var isExpanded = false;
var isMenuOpen = false;
var isDragging = false;
var dragStartMouseX = 0;
var dragStartMouseY = 0;
var dragStartWinX = 0;
var dragStartTopY = 0;
var dragTimer = null;
var leaveMissTicks = 0;
var nativeHovered = false;
var isHiddenByHost = false;

function evalJs(code) {
  try {
    webView.evaluateJavaScriptCompletionHandler($(code), function (_res, _err) {});
  } catch (e) {}
}

function resizePanel(targetH, cornerRadius) {
  var h = Math.max(COLLAPSED_H, Math.round(targetH));
  var r = typeof cornerRadius === "number" ? cornerRadius : COLLAPSED_R;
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
  webView.setFrame(inner);
  applyRoundedGeometry(WIDTH, currentH, currentR);
}

function updateDesiredSize() {
  if (isMenuOpen) {
    resizePanel(desiredMenuH, MENU_R);
  } else if (isExpanded) {
    resizePanel(desiredExpandedH, EXPANDED_R);
  } else {
    resizePanel(COLLAPSED_H, COLLAPSED_R);
  }
}

function stopDragLoop(save) {
  if (dragTimer) {
    try {
      dragTimer.invalidate;
    } catch (e) {}
    dragTimer = null;
  }
  if (isDragging) {
    isDragging = false;
    if (save) {
      writeJsonFile(POS_PATH, { x: currentX, topY: currentTopY });
    }
  }
}

function applyDragAt(mouseX, mouseY) {
  var dx = mouseX - dragStartMouseX;
  var dy = mouseY - dragStartMouseY;
  var pos = clampOrigin(dragStartWinX + dx, dragStartTopY + dy, WIDTH, currentH);
  currentX = pos.x;
  currentTopY = pos.topY;
  var frame = $.NSMakeRect(currentX, currentTopY - currentH, WIDTH, currentH);
  panel.setFrameOrigin($.NSMakePoint(frame.origin.x, frame.origin.y));
}

ObjC.registerSubclass({
  name: "PulseDragTickTarget",
  superclass: "NSObject",
  methods: {
    "onDragTick:": {
      types: ["void", ["id"]],
      implementation: function () {
        if (!isDragging) return;
        var loc = $.NSEvent.mouseLocation;
        applyDragAt(loc.x, loc.y);
        var buttons = $.NSEvent.pressedMouseButtons;
        if ((buttons & 1) === 0) {
          stopDragLoop(true);
        }
      }
    }
  }
});
var dragTickTarget = $.PulseDragTickTarget.alloc.init;
retainedObjects.push(dragTickTarget);

// WKScriptMessageHandler WITHOUT `protocols` (avoids JXA -2700 error)
ObjC.registerSubclass({
  name: "PulseIslandMessageHandler",
  superclass: "NSObject",
  methods: {
    "userContentController:didReceiveScriptMessage:": {
      types: ["void", ["id", "id"]],
      implementation: function (_ucc, message) {
        try {
          var bodyStr = ObjC.unwrap(message.body);
          var payload = typeof bodyStr === "string" ? JSON.parse(bodyStr) : bodyStr;
          if (!payload || !payload.type) return;

          if (payload.type === "setHoverState") {
            isExpanded = Boolean(payload.expanded);
            isMenuOpen = Boolean(payload.menuOpen);
            if (typeof payload.expandedH === "number" && isFinite(payload.expandedH)) {
              desiredExpandedH = Math.max(104, Math.min(180, Math.round(payload.expandedH)));
            }
            if (typeof payload.menuH === "number" && isFinite(payload.menuH)) {
              desiredMenuH = Math.max(170, Math.min(340, Math.round(payload.menuH)));
            }
            updateDesiredSize();
          } else if (payload.type === "setHostOnly") {
            HOST_ONLY = Boolean(payload.value);
          } else if (payload.type === "setTheme") {
            applyGlassTheme(String(payload.value || "dark"));
          } else if (payload.type === "dragStart") {
            stopDragLoop(false);
            var loc = $.NSEvent.mouseLocation;
            isDragging = true;
            dragStartMouseX = loc.x;
            dragStartMouseY = loc.y;
            dragStartWinX = currentX;
            dragStartTopY = currentTopY;
            dragTimer = $.NSTimer.scheduledTimerWithTimeIntervalTargetSelectorUserInfoRepeats(
              0.016,
              dragTickTarget,
              "onDragTick:",
              $(),
              true
            );
          } else if (payload.type === "dragMove") {
            if (isDragging) {
              var locM = $.NSEvent.mouseLocation;
              applyDragAt(locM.x, locM.y);
            }
          } else if (payload.type === "dragEnd") {
            stopDragLoop(true);
          } else if (payload.type === "close") {
            stopDragLoop(false);
            removeLock();
            app.terminate($());
          }
        } catch (e) {}
      }
    }
  }
});
var msgHandler = $.PulseIslandMessageHandler.alloc.init;
retainedObjects.push(msgHandler);
userContentController.addScriptMessageHandlerName(msgHandler, $("pulseIsland"));

function isAntigravityFrontmost() {
  if (!HOST_ONLY) return true;
  var front = $.NSWorkspace.sharedWorkspace.frontmostApplication;
  if (!front || front.isNil()) return true;
  var name = front.localizedName && !front.localizedName.isNil() ? ObjC.unwrap(front.localizedName) : "";
  var bid = front.bundleIdentifier && !front.bundleIdentifier.isNil() ? ObjC.unwrap(front.bundleIdentifier) : "";
  var pid = front.processIdentifier;
  if (pid === myPid) return true;
  return /antigravity/i.test(name) || /antigravity/i.test(bid);
}

var tickCounter = 0;
ObjC.registerSubclass({
  name: "PulseWatchdogTarget",
  superclass: "NSObject",
  methods: {
    "onHoverTick:": {
      types: ["void", ["id"]],
      implementation: function () {
        tickCounter += 1;

        if (!isDragging && !isHiddenByHost) {
          var pt = $.NSEvent.mouseLocation;
          var fr = panel.frame;
          var inside =
            pt.x >= fr.origin.x - 4 &&
            pt.x <= fr.origin.x + fr.size.width + 4 &&
            pt.y >= fr.origin.y - 4 &&
            pt.y <= fr.origin.y + fr.size.height + 4;
          if (inside) {
            leaveMissTicks = 0;
            if (!nativeHovered) {
              nativeHovered = true;
              evalJs("window.__pulseIslandHover && window.__pulseIslandHover(true);");
            }
          } else if (nativeHovered) {
            leaveMissTicks += 1;
            if (leaveMissTicks >= 2) {
              nativeHovered = false;
              leaveMissTicks = 0;
              evalJs("window.__pulseIslandHover && window.__pulseIslandHover(false);");
            }
          }
        }

        if (tickCounter % 5 === 0) {
          if (PARENT_PID > 1 && !isPidAlive(PARENT_PID)) {
            removeLock();
            app.terminate($());
            return;
          }
          var shouldShow = isAntigravityFrontmost();
          if (shouldShow && isHiddenByHost) {
            isHiddenByHost = false;
            panel.orderFrontRegardless;
          } else if (!shouldShow && !isHiddenByHost) {
            isHiddenByHost = true;
            isExpanded = false;
            isMenuOpen = false;
            nativeHovered = false;
            updateDesiredSize();
            evalJs("window.__pulseIslandHover && window.__pulseIslandHover(false);");
            panel.orderOut($());
          }
        }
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
        stopDragLoop(false);
        removeLock();
      }
    }
  }
});

var watchdog = $.PulseWatchdogTarget.alloc.init;
retainedObjects.push(watchdog);

var hoverTimer = $.NSTimer.scheduledTimerWithTimeIntervalTargetSelectorUserInfoRepeats(
  0.12,
  watchdog,
  "onHoverTick:",
  $(),
  true
);
retainedObjects.push(hoverTimer);

$.NSNotificationCenter.defaultCenter.addObserverSelectorNameObject(
  watchdog,
  "onScreenChange:",
  $.NSApplicationDidChangeScreenParametersNotification,
  $()
);
$.NSNotificationCenter.defaultCenter.addObserverSelectorNameObject(
  watchdog,
  "onAppTerminate:",
  $.NSApplicationWillTerminateNotification,
  $()
);

if (BRIDGE_URL) {
  var targetUrl = BRIDGE_URL + "/island.html?token=" + encodeURIComponent(BRIDGE_TOKEN);
  var req = $.NSURLRequest.requestWithURL($.NSURL.URLWithString($(targetUrl)));
  webView.loadRequest(req);
}

panel.orderFrontRegardless;
app.run;
