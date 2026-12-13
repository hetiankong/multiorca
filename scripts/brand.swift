import AppKit

let destination = URL(fileURLWithPath: CommandLine.arguments[1])
func color(_ r: CGFloat,_ g: CGFloat,_ b: CGFloat) -> NSColor {
    NSColor(srgbRed: r / 255, green: g / 255, blue: b / 255, alpha: 1)
}
func paint(size: Int, file: String) throws {
    let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size,
        bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
        bytesPerRow: 0, bitsPerPixel: 0)!
    let context = NSGraphicsContext(bitmapImageRep: rep)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = context
    let scale = CGFloat(size) / 1024
    context.cgContext.scaleBy(x:scale, y:scale)
    let rect = NSRect(x:96,y:96,width:832,height:832)
    let tile = NSBezierPath(roundedRect: rect, xRadius:188,yRadius:188)
    NSGradient(starting:color(14,24,49),ending:color(31,67,98))!.draw(in:tile,angle:83)
    let back = NSBezierPath()
    back.move(to:NSPoint(x:191,y:334))
    back.curve(to:NSPoint(x:577,y:783),controlPoint1:NSPoint(x:389,y:413),controlPoint2:NSPoint(x:321,y:708))
    back.curve(to:NSPoint(x:802,y:386),controlPoint1:NSPoint(x:517,y:556),controlPoint2:NSPoint(x:657,y:412))
    back.curve(to:NSPoint(x:191,y:334),controlPoint1:NSPoint(x:611,y:209),controlPoint2:NSPoint(x:365,y:216))
    NSGradient(starting:color(34,138,221),ending:color(119,247,226))!.draw(in:back,angle:64)
    let wave = NSBezierPath()
    wave.move(to:NSPoint(x:174,y:305))
    wave.curve(to:NSPoint(x:786,y:660),controlPoint1:NSPoint(x:555,y:278),controlPoint2:NSPoint(x:545,y:632))
    wave.curve(to:NSPoint(x:845,y:397),controlPoint1:NSPoint(x:746,y:569),controlPoint2:NSPoint(x:760,y:461))
    wave.curve(to:NSPoint(x:174,y:305),controlPoint1:NSPoint(x:616,y:165),controlPoint2:NSPoint(x:326,y:214))
    color(21,43,76).setStroke()
    wave.lineWidth=36
    wave.lineJoinStyle = .round
    wave.stroke()
    NSGradient(starting:color(164,216,255),ending:color(249,254,255))!.draw(in:wave,angle:65)
    NSGraphicsContext.restoreGraphicsState()
    try rep.representation(using:.png,properties:[:])!.write(to:destination.appendingPathComponent(file))
}
for points in [16,32,128,256,512] {
    let base = "icon_\(points)x\(points)"
    try paint(size:points,file:base + ".png")
    try paint(size:points*2,file:base + "@2x.png")
}
