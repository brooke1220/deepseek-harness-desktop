import { readFileSync, writeFileSync } from 'node:fs'

const [sourceDirectory, outputFile] = process.argv.slice(2)
if (sourceDirectory === undefined || outputFile === undefined) {
  throw new Error('Usage: node scripts/create-icns.mjs <png-directory> <output.icns>')
}

// Modern macOS icon payloads are PNG images wrapped in the documented ICNS
// container. Keeping this tiny packer here avoids relying on iconutil, whose
// iconset conversion is unreliable in some sandboxed macOS environments.
const entries = [
  ['icp4', '16.png'],
  ['icp5', '32.png'],
  ['icp6', '64.png'],
  ['ic11', '32.png'],
  ['ic12', '64.png'],
  ['ic07', '128.png'],
  ['ic13', '256.png'],
  ['ic08', '256.png'],
  ['ic14', '512.png'],
  ['ic09', '512.png'],
  ['ic10', '1024.png'],
]

const chunks = entries.map(([type, filename]) => {
  const image = readFileSync(`${sourceDirectory}/${filename}`)
  const chunk = Buffer.alloc(8 + image.length)
  chunk.write(type, 0, 4, 'ascii')
  chunk.writeUInt32BE(chunk.length, 4)
  image.copy(chunk, 8)
  return chunk
})

const output = Buffer.alloc(8 + chunks.reduce((total, chunk) => total + chunk.length, 0))
output.write('icns', 0, 4, 'ascii')
output.writeUInt32BE(output.length, 4)
let offset = 8
for (const chunk of chunks) {
  chunk.copy(output, offset)
  offset += chunk.length
}
writeFileSync(outputFile, output)
