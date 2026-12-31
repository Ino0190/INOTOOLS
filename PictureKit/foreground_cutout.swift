import AppKit
import CoreImage
import Vision

let args = CommandLine.arguments
if args.count != 3 {
    fputs("usage: foreground_cutout input.png output.png\n", stderr)
    exit(2)
}
let input = URL(fileURLWithPath: args[1])
let output = URL(fileURLWithPath: args[2])
guard let image = NSImage(contentsOf: input),
      let data = image.tiffRepresentation,
      let bitmap = NSBitmapImageRep(data: data),
      let cgImage = bitmap.cgImage else {
    fatalError("画像を読めません")
}
let handler = VNImageRequestHandler(cgImage: cgImage)
let request = VNGenerateForegroundInstanceMaskRequest()
try handler.perform([request])
guard let result = request.results?.first else {
    fatalError("切り抜く被写体が見つかりません")
}
let buffer = try result.generateMaskedImage(
    ofInstances: result.allInstances,
    from: handler,
    croppedToInstancesExtent: false
)
let ci = CIImage(cvPixelBuffer: buffer)
let context = CIContext()
try context.writePNGRepresentation(
    of: ci,
    to: output,
    format: .RGBA8,
    colorSpace: CGColorSpace(name: CGColorSpace.sRGB)!
)
