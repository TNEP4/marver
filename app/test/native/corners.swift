// The window's corner radius on this Mac (spec 41 section 2, app 1.3.1): the release check that keeps
// src/main/corners.ts's table true. scripts/release.mjs compiles and runs it on the build machine at preflight and
// refuses the release when the radius differs from the table for this macOS major, or the major is not in the table.
//
// It makes one NSWindow with the app's own style - Electron's titleBarStyle 'hidden': titled, closable,
// miniaturizable, resizable, full-size content view, a transparent title bar, no title - and never shows it (no
// orderFront, an accessory app: no Dock icon, no menu bar). It reads:
//   - public (macOS 26+): NSView.edgeInsets(for: .safeArea(cornerAdaptation:)) of the content view - the bottom inset
//     with vertical adaptation and the right inset with horizontal adaptation are the corner's radius (2 Dec, 26.6.2:
//     safeV [32,0,16,0], safeH [32,78,0,16]);
//   - private, a cross-check and the only source before macOS 26: NSWindow's _effectiveCornerRadius (else
//     _cornerRadius), read only when the window answers the selector.
// It prints one JSON line: {"macos", "radius", "public", "private", "safeH", "safeV", "_cornerRadius", ...}.
// `radius` is the public value when there is one, else the private one; null when neither could be read.
// Exit 0 whenever it printed; the judging is release.mjs's (`judgeCorners`).
//
//   swiftc -O test/native/corners.swift -o corners && ./corners
import AppKit

setvbuf(stdout, nil, _IOLBF, 0)
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 800, height: 600),
  styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
w.titlebarAppearsTransparent = true
w.titleVisibility = .hidden
w.isReleasedWhenClosed = false
let v = w.contentView!

var out: [String: Any] = ["macos": ProcessInfo.processInfo.operatingSystemVersion.majorVersion]
var priv: Double? = nil
for key in ["_cornerRadius", "_effectiveCornerRadius", "_topCornerRadius", "_bottomCornerRadius"] {
  let sel = NSSelectorFromString(key)
  if w.responds(to: sel), let n = w.value(forKey: key) as? NSNumber { out[key] = n.doubleValue }
}
priv = (out["_effectiveCornerRadius"] as? Double) ?? (out["_cornerRadius"] as? Double)
var pub: Double? = nil
if #available(macOS 26.0, *) {
  let h = v.edgeInsets(for: .safeArea(cornerAdaptation: .horizontal))
  let vv = v.edgeInsets(for: .safeArea(cornerAdaptation: .vertical))
  out["safeH"] = [h.top, h.left, h.bottom, h.right]
  out["safeV"] = [vv.top, vv.left, vv.bottom, vv.right]
  // the two adaptations name the same corner: a disagreement reads as no public value (the release then refuses)
  if vv.bottom > 0 && vv.bottom == h.right { pub = Double(vv.bottom) }
}
out["public"] = pub ?? NSNull()
out["private"] = priv ?? NSNull()
out["radius"] = pub ?? priv ?? NSNull()
let d = try! JSONSerialization.data(withJSONObject: out, options: [.sortedKeys])
print(String(data: d, encoding: .utf8)!)
