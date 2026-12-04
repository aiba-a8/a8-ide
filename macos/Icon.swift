import AppKit

let size = 1024
let bitmap = NSBitmapImageRep(
    bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size,
    bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true,
    isPlanar: false, colorSpaceName: .deviceRGB,
    bytesPerRow: 0, bitsPerPixel: 0
)!
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)

let bounds = NSRect(x: 0, y: 0, width: size, height: size)
NSColor.clear.setFill()
bounds.fill()
let tile = NSBezierPath(roundedRect: NSRect(x: 44, y: 44, width: 936, height: 936), xRadius: 210, yRadius: 210)
NSColor(srgbRed: 25.0 / 255, green: 132.0 / 255, blue: 242.0 / 255, alpha: 1).setFill()
tile.fill()

let font = NSFont.systemFont(ofSize: 520, weight: .heavy)
let label = NSMutableAttributedString(string: "A8", attributes: [
    .font: font,
    .foregroundColor: NSColor.white,
    .kern: -36
])
label.addAttribute(.foregroundColor, value: NSColor(calibratedRed: 0.55, green: 0.87, blue: 1, alpha: 1),
                   range: NSRange(location: 1, length: 1))
let textSize = label.size()
label.draw(at: NSPoint(x: (CGFloat(size) - textSize.width) / 2 - 5,
                       y: (CGFloat(size) - textSize.height) / 2 + 24))
NSGraphicsContext.restoreGraphicsState()

let output = URL(fileURLWithPath: CommandLine.arguments[1])
try bitmap.representation(using: .png, properties: [:])!.write(to: output)
