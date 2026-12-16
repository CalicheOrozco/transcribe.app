// Word export, loaded on demand (the docx library is ~100 KB).
import { AlignmentType, Document, HeadingLevel, Packer, Paragraph, TextRun } from "docx"
import { transcriptBlocks, type ExportContent, type Segment, type ViewMode } from "./transcript.ts"

type DocxOptions = {
  title: string
  segments: Segment[]
  view: ViewMode
  content: ExportContent
  /** [label, value] pairs shown under the title. */
  meta: [string, string][]
}

const MUTED = "6B7280"
const TIME = "0369A1"

export async function buildDocx({ title, segments, view, content, meta }: DocxOptions) {
  const children: Paragraph[] = [
    new Paragraph({ text: title, heading: HeadingLevel.HEADING_1 }),
    new Paragraph({
      spacing: { after: 240 },
      children: meta.flatMap(([label, value], i) => [
        ...(i ? [new TextRun({ text: "   ·   ", color: MUTED })] : []),
        new TextRun({ text: `${label}: `, bold: true, color: MUTED, size: 20 }),
        new TextRun({ text: value, color: MUTED, size: 20 }),
      ]),
    }),
  ]

  for (const { time, lines } of transcriptBlocks(segments, view, content)) {
    const [first, second] = lines
    if (time) {
      children.push(
        new Paragraph({
          spacing: { after: second === undefined ? 80 : 0 },
          children: [
            new TextRun({ text: `[${time}]  `, bold: true, color: TIME, font: "Consolas", size: 20 }),
            new TextRun({ text: first }),
          ],
        }),
      )
      if (second !== undefined)
        children.push(
          new Paragraph({
            indent: { left: 720 },
            spacing: { after: 140 },
            children: [new TextRun({ text: second, italics: true, color: MUTED })],
          }),
        )
    } else {
      children.push(
        new Paragraph({
          alignment: AlignmentType.JUSTIFIED,
          spacing: { after: second === undefined ? 200 : 80, line: 300 },
          children: [new TextRun({ text: first })],
        }),
      )
      if (second !== undefined)
        children.push(
          new Paragraph({
            alignment: AlignmentType.JUSTIFIED,
            spacing: { after: 240, line: 300 },
            children: [new TextRun({ text: second, italics: true, color: MUTED })],
          }),
        )
    }
  }

  const doc = new Document({
    creator: "Transcribe",
    title,
    styles: { default: { document: { run: { font: "Calibri", size: 22 } } } },
    sections: [{ children }],
  })
  return Packer.toBlob(doc)
}
