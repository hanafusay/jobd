import AppKit
let size = NSSize(width: 1024, height: 1024)
let image = NSImage(size: size)
image.lockFocus()
NSColor(calibratedRed: 0, green: 0.55, blue: 0.59, alpha: 1).setFill()
NSBezierPath(roundedRect: NSRect(x: 64, y: 64, width: 896, height: 896), xRadius: 190, yRadius: 190).fill()
NSColor.white.setStroke()
let circle = NSBezierPath(ovalIn: NSRect(x: 240, y: 240, width: 544, height: 544))
circle.lineWidth = 48
circle.stroke()
let hands = NSBezierPath()
hands.move(to: NSPoint(x: 512, y: 695))
hands.line(to: NSPoint(x: 512, y: 512))
hands.line(to: NSPoint(x: 645, y: 420))
hands.lineWidth = 48
hands.lineCapStyle = .round
hands.lineJoinStyle = .round
hands.stroke()
image.unlockFocus()
let bitmap = NSBitmapImageRep(data: image.tiffRepresentation!)!
try bitmap.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))
