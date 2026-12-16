import { fill, STRINGS, type UiLang } from "@/i18n/ui.ts"
import { ASR_MODELS, LANGS, langName, type AsrModelKey } from "@/scripts/languages.ts"
import { createAudioService, NoAudioError, type AudioStep } from "@/scripts/media/audio.ts"
import { createTransformersClient, RetryOnCpuError } from "@/scripts/transformersClient.ts"
import { createTranslationService, type TranslationStatus } from "@/scripts/translation.ts"
import {
  formatDuration,
  formatTimestamp,
  liveSegments,
  paragraphs,
  segmentsFromOutput,
  transcriptToText,
  type ExportContent,
  type LiveWindow,
  type Segment,
  type ViewMode,
} from "@/scripts/transcript.ts"
import { CHUNK_LENGTH_S, SAMPLE_RATE } from "@/scripts/windows.ts"

type StepKey = "audio" | "model" | "language" | "transcribe"
type StepState = "pending" | "active" | "done" | "error"

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T

export function start() {
  const uiLang = (document.documentElement.lang === "en" ? "en" : "es") as UiLang
  const t = STRINGS[uiLang]
  const name = (code: string) => langName(code, uiLang)

  const ui = {
    drop: $("drop"),
    file: $<HTMLInputElement>("file"),
    fileName: $("file-name"),
    mediaWrap: $("media-wrap"),
    audioLang: $<HTMLSelectElement>("audio-lang"),
    model: $<HTMLSelectElement>("model"),
    start: $<HTMLButtonElement>("start"),
    cancel: $<HTMLButtonElement>("cancel"),
    pause: $<HTMLButtonElement>("pause"),
    process: $("process"),
    elapsed: $("elapsed"),
    remaining: $("remaining"),
    device: $("device"),
    status: $("status"),
    meta: $("transcript-meta"),
    tools: $("tools"),
    targetLang: $<HTMLSelectElement>("target-lang"),
    translate: $<HTMLButtonElement>("translate"),
    retranslate: $<HTMLButtonElement>("retranslate"),
    showTranslationWrap: $("show-translation-wrap"),
    showTranslation: $<HTMLInputElement>("show-translation"),
    translateStatus: $("translate-status"),
    exportContent: $<HTMLSelectElement>("export-content"),
    copy: $<HTMLButtonElement>("copy"),
    copyTip: $("copy-tip"),
    downloadTxt: $<HTMLButtonElement>("download-txt"),
    downloadDocx: $<HTMLButtonElement>("download-docx"),
    hint: $("hint"),
    liveBadge: $("live-badge"),
    body: $("transcript"),
  }

  // ── State ──
  let file: File | null = null
  let mediaUrl = ""
  let player: HTMLMediaElement | null = null
  let duration = 0
  let segments: Segment[] = []
  let sourceLang = ""
  let translationLang = ""
  let view: ViewMode = "timed"
  let runId = 0
  let running = false
  let translating = false
  let translateEngine = ""

  // Live transcription
  let liveWindows: LiveWindow[] = []
  let windowTotal = 1
  let currentWindow = 0
  let windowsDone = 0
  let transcribeStartedAt = 0
  let runStartedAt = 0
  let clock: ReturnType<typeof setInterval> | undefined
  // Pause: requested by the user, and the moment it took effect (0 = not yet).
  let pauseRequested = false
  let pausedAt = 0
  let liveRender = 0

  // ── Services ──
  let modelBytesSeen = false
  const client = createTransformersClient({
    onProgress(key, payload: any) {
      if (key === "asr") onModelProgress(payload)
      else if (key === "translation" && payload?.status === "progress_total" && translating)
        setTranslateStatus(
          `${fill(t.translate.downloading, { engine: translateEngine })} ${Math.round(payload.progress)}%`,
        )
    },
    onEvent: onLiveEvent,
  })
  const audioService = createAudioService({
    onStep(step: AudioStep) {
      if (step === "loadingFfmpeg") setStep("audio", "active", t.process.audioFfmpeg)
    },
    onProgress(ratio) {
      setStepProgress("audio", ratio)
      if (ratio != null) setStep("audio", "active", `${Math.round(ratio * 100)}%`)
    },
    onDownload(loaded, total) {
      setStep("audio", "active", `${t.process.audioFfmpeg} ${mb(loaded)} / ${mb(total)}`)
      setStepProgress("audio", total ? loaded / total : null)
    },
  })
  const translator = createTranslationService(client)

  // ── Helpers ──
  const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`
  const stepEl = (key: StepKey) => ui.process.querySelector<HTMLElement>(`[data-step="${key}"]`)!

  function setStep(key: StepKey, state: StepState, detail?: string) {
    const el = stepEl(key)
    el.dataset.state = state
    const icon = el.querySelector(".step-icon")!
    const index = ["audio", "model", "language", "transcribe"].indexOf(key) + 1
    icon.textContent = state === "done" ? "✓" : state === "error" ? "!" : String(index)
    if (detail !== undefined) el.querySelector(".step-detail")!.textContent = detail
    if (state !== "active") setStepProgress(key, undefined)
  }

  /** ratio: number = determinate, null = indeterminate, undefined = hide. */
  function setStepProgress(key: StepKey, ratio: number | null | undefined) {
    const bar = stepEl(key).querySelector("progress")!
    bar.hidden = ratio === undefined
    if (ratio == null) bar.removeAttribute("value")
    else bar.value = Math.min(1, Math.max(0, ratio))
  }

  function setStatus(message: string, kind: "info" | "error" | "ok" = "info") {
    ui.status.textContent = message
    ui.status.className = `mt-3 text-sm empty:hidden ${
      kind === "error" ? "text-rose-300" : kind === "ok" ? "text-emerald-300" : "text-slate-300"
    }`
  }

  function setTranslateStatus(message: string, error = false) {
    ui.translateStatus.textContent = message
    ui.translateStatus.classList.toggle("text-rose-300", error)
  }

  function tickClock() {
    if (!runStartedAt) return
    ui.elapsed.textContent = formatDuration((performance.now() - runStartedAt) / 1000)
    if (windowsDone > 0 && transcribeStartedAt) {
      const perWindow = (performance.now() - transcribeStartedAt) / 1000 / windowsDone
      ui.remaining.textContent = formatDuration(perWindow * (windowTotal - windowsDone))
    } else {
      ui.remaining.textContent = "–"
    }
  }

  // ── File selection ──
  function setFile(next: File | null) {
    if (!next) return
    if (running) cancel()
    file = next
    ui.fileName.textContent = next.name
    ui.start.disabled = false
    if (mediaUrl) URL.revokeObjectURL(mediaUrl)
    mediaUrl = URL.createObjectURL(next)
    const isVideo = next.type.startsWith("video/") || /\.(mp4|mov|webm|mkv|m4v|avi)$/i.test(next.name)
    player = document.createElement(isVideo ? "video" : "audio")
    player.src = mediaUrl
    player.controls = true
    player.preload = "metadata"
    player.className = isVideo ? "block max-h-72 w-full" : "block w-full"
    player.addEventListener("timeupdate", highlightActive)
    player.addEventListener("seeked", highlightActive)
    ui.mediaWrap.replaceChildren(player)
    ui.mediaWrap.classList.remove("hidden")
    resetTranscript()
  }

  ui.file.addEventListener("change", () => setFile(ui.file.files?.[0] ?? null))
  ui.drop.addEventListener("dragover", (e) => {
    e.preventDefault()
    ui.drop.dataset.dragging = ""
  })
  ui.drop.addEventListener("dragleave", () => delete ui.drop.dataset.dragging)
  ui.drop.addEventListener("drop", (e) => {
    e.preventDefault()
    delete ui.drop.dataset.dragging
    setFile(e.dataTransfer?.files?.[0] ?? null)
  })

  function resetTranscript() {
    segments = []
    translationLang = ""
    sourceLang = ""
    ui.meta.textContent = ""
    ui.tools.hidden = true
    ui.hint.hidden = true
    ui.liveBadge.hidden = true
    setTranslateStatus("")
    ui.body.innerHTML = `<p class="text-sm text-slate-500">${t.transcript.empty}</p>`
    updateTranslationUi()
  }

  // ── Transcription run ──
  ui.start.addEventListener("click", () => void run())
  ui.cancel.addEventListener("click", () => {
    if (confirm(t.options.confirmCancel)) cancel()
  })
  ui.pause.addEventListener("click", () => setPaused(!pauseRequested))

  function setPaused(on: boolean) {
    if (!running || on === pauseRequested) return
    pauseRequested = on
    setPauseButton(on)
    if (on) {
      client.pause("asr")
      setStatus(t.process.pausing)
    } else {
      client.resume("asr")
      resumeClock()
      setStatus("")
    }
  }

  // The elapsed time and the estimate leave out the time spent paused.
  function resumeClock() {
    if (!pausedAt) return
    const pausedFor = performance.now() - pausedAt
    pausedAt = 0
    runStartedAt += pausedFor
    if (transcribeStartedAt) transcribeStartedAt += pausedFor
    clearInterval(clock)
    clock = setInterval(tickClock, 1000)
    tickClock()
  }

  function resetPause() {
    pauseRequested = false
    pausedAt = 0
    ui.pause.hidden = true
    setPauseButton(false)
  }

  // Icon-only button: the icon swaps through data-paused, the name through the label.
  function setPauseButton(paused: boolean) {
    ui.pause.toggleAttribute("data-paused", paused)
    const label = paused ? t.options.resume : t.options.pause
    ui.pause.title = label
    ui.pause.setAttribute("aria-label", label)
  }

  function setRunning(on: boolean) {
    running = on
    ui.start.disabled = on || !file
    ui.cancel.hidden = !on
    if (!on) resetPause()
    ui.audioLang.disabled = on
    ui.model.disabled = on
    if (!on) {
      clearInterval(clock)
      tickClock()
      ui.remaining.textContent = "–"
    }
  }

  function cancel() {
    runId++
    client.terminate("asr")
    setRunning(false)
    for (const key of ["audio", "model", "language", "transcribe"] as StepKey[])
      if (stepEl(key).dataset.state === "active") setStep(key, "pending")
    setStatus(t.process.canceled)
    ui.liveBadge.hidden = true
    if (!segments.length) resetTranscript()
  }

  async function run(retryOnCpu = false) {
    if (!file) return
    const id = ++runId
    const current = file
    const forced = ui.audioLang.value
    const model = ASR_MODELS[ui.model.value as AsrModelKey].id

    resetTranscript()
    ui.process.hidden = false
    for (const key of ["audio", "model", "language", "transcribe"] as StepKey[]) setStep(key, "pending", "")
    setStatus(retryOnCpu ? t.process.retryCpu : "")
    ui.device.textContent = "–"
    runStartedAt = performance.now()
    transcribeStartedAt = 0
    windowsDone = 0
    resetPause()
    clearInterval(clock)
    clock = setInterval(tickClock, 1000)
    tickClock()
    setRunning(true)

    try {
      // The model downloads while the audio is being extracted.
      modelBytesSeen = false
      setStep("model", "active", "")
      setStepProgress("model", null)
      const modelReady = (client.call("ensure-asr", { model }) as Promise<any>).then((result) => {
        if (id !== runId) return
        setStep("model", "done", modelBytesSeen ? model.split("/")[1] : t.process.modelCached)
        ui.device.textContent = result?.device === "webgpu" ? t.process.gpu : t.process.cpu
      })
      modelReady.catch(() => {})

      setStep("audio", "active", "")
      setStepProgress("audio", null)
      const audio = await audioService.extractAudio(current)
      if (id !== runId) return
      duration = audio.length / SAMPLE_RATE
      setStep("audio", "done", formatTimestamp(duration))

      await modelReady
      if (id !== runId) return

      // Language
      if (forced) setStep("language", "done", `${name(forced)} · ${t.process.languageForced}`)
      else setStep("language", "active", "")

      // Transcription
      liveWindows = []
      currentWindow = 0
      windowTotal = 1
      transcribeStartedAt = performance.now()
      setStep("transcribe", "active", "")
      setStepProgress("transcribe", 0)
      ui.liveBadge.hidden = false
      ui.pause.hidden = false
      const result: any = await client.call(
        "transcribe",
        { audio, language: forced || null },
        [audio.buffer],
      )
      if (id !== runId) return

      sourceLang = result.language || forced || "en"
      segments = segmentsFromOutput(result.output, duration)
      setStep("transcribe", "done", fill(t.transcript.segments, { count: segments.length }))
      setStep("language", "done", stepEl("language").querySelector(".step-detail")!.textContent || name(sourceLang))
      ui.liveBadge.hidden = true
      setRunning(false)
      setStatus(fill(t.process.finished, { time: formatDuration((performance.now() - runStartedAt) / 1000) }), "ok")
      ui.targetLang.value = sourceLang === "es" ? "en" : "es"
      renderTranscript()
    } catch (error: any) {
      if (id !== runId) return
      if (error instanceof RetryOnCpuError && !retryOnCpu) {
        // The audio buffer went to the failed GPU worker: decode it again.
        return run(true)
      }
      console.error(error)
      setRunning(false)
      ui.liveBadge.hidden = true
      for (const key of ["audio", "model", "language", "transcribe"] as StepKey[])
        if (stepEl(key).dataset.state === "active") setStep(key, "error")
      setStatus(
        error instanceof NoAudioError
          ? t.process.noAudio
          : fill(t.process.error, { message: error?.message || String(error) }),
        "error",
      )
    }
  }

  function onModelProgress(p: any) {
    if (p?.status !== "progress_total" || !p.total) return
    modelBytesSeen = true
    setStep("model", "active", `${mb(p.loaded)} / ${mb(p.total)} (${Math.round(p.progress)}%)`)
    setStepProgress("model", p.loaded / p.total)
  }

  function onLiveEvent(event: any) {
    if (!running) return
    switch (event.type) {
      case "language":
        if (!ui.audioLang.value && event.language) setStep("language", "done", name(event.language))
        break
      case "chunk-start": {
        windowTotal = event.total
        currentWindow = event.index
        liveWindows[event.index] = { index: event.index, offset: event.offset, parts: [] }
        updateTranscribeProgress(0)
        break
      }
      case "partial": {
        const w = liveWindows[event.index]
        if (!w) break
        if (event.event === "start") w.parts.push({ start: event.time, text: "" })
        else if (event.event === "text") {
          if (!w.parts.length) w.parts.push({ start: 0, text: "" })
          w.parts[w.parts.length - 1].text += event.text
        } else if (event.event === "reseek") {
          // A new decoding pass redoes the last, unfinished sentence.
          if (w.parts.length && w.parts[w.parts.length - 1].end == null) w.parts.pop()
        } else if (event.event === "end" && w.parts.length) {
          w.parts[w.parts.length - 1].end = event.time
          updateTranscribeProgress(Math.min(1, event.time / CHUNK_LENGTH_S))
        }
        scheduleLiveRender()
        break
      }
      case "chunk-end":
        windowsDone = event.index + 1
        updateTranscribeProgress(1)
        tickClock()
        break
      case "paused":
        if (!pauseRequested) break
        pausedAt = performance.now()
        clearInterval(clock)
        tickClock()
        setStatus(t.process.paused)
        break
    }
  }

  function updateTranscribeProgress(within: number) {
    const done = Math.min(1, (currentWindow + within) / windowTotal)
    setStep(
      "transcribe",
      "active",
      `${fill(t.process.window, { current: currentWindow + 1, total: windowTotal })} · ${Math.round(done * 100)}%`,
    )
    setStepProgress("transcribe", done)
  }

  function scheduleLiveRender() {
    if (liveRender) return
    liveRender = requestAnimationFrame(() => {
      liveRender = 0
      if (!running) return
      const live = liveSegments(liveWindows, windowTotal)
      if (!live.length) return
      const nearBottom = ui.body.scrollHeight - ui.body.scrollTop - ui.body.clientHeight < 80
      ui.body.replaceChildren(
        view === "timed" ? renderTimed(live, { live: true }) : renderPlain(live, { live: true }),
      )
      if (nearBottom) ui.body.scrollTop = ui.body.scrollHeight
    })
  }

  // ── Rendering ──
  const withHours = () => duration >= 3600
  const showingTranslation = () => !!translationLang && ui.showTranslation.checked

  function renderTimed(list: Segment[], { live = false } = {}) {
    const wrap = document.createElement("div")
    wrap.className = `flex flex-col gap-0.5 ${showingTranslation() && !live ? "with-translation" : ""}`
    if (showingTranslation() && !live) {
      const head = document.createElement("div")
      head.className = "seg-row text-xs font-medium tracking-wide text-slate-500 uppercase"
      head.innerHTML = `<span></span><span>${t.translate.original} · ${name(sourceLang)}</span><span>${name(translationLang)}</span>`
      wrap.append(head)
    }
    list.forEach((segment, i) => {
      const row = document.createElement("div")
      row.className = `seg-row ${live ? "is-live" : ""} ${segment.stale ? "is-stale" : ""}`
      row.dataset.i = String(i)

      const time = document.createElement("button")
      time.type = "button"
      time.className = "seg-time"
      time.textContent = formatTimestamp(segment.start, withHours())
      time.dataset.seek = String(segment.start)

      const text = document.createElement("p")
      text.className = "seg-text"
      text.textContent = segment.text
      if (!live) {
        text.contentEditable = "plaintext-only"
        text.spellcheck = true
        text.dataset.edit = String(i)
      }
      row.append(time, text)

      if (showingTranslation() && !live) {
        const tr = document.createElement("p")
        tr.className = "seg-tr"
        tr.textContent = segment.translation ?? ""
        if (segment.stale) tr.title = t.translate.stale
        row.append(tr)
      }
      wrap.append(row)
    })
    return wrap
  }

  function renderPlain(list: Segment[], { live = false } = {}) {
    const wrap = document.createElement("div")
    const both = showingTranslation() && !live
    wrap.className = "flex flex-col gap-4 leading-relaxed"
    for (const group of paragraphs(list)) {
      const row = document.createElement("div")
      row.className = both ? "grid gap-4 md:grid-cols-2" : ""
      const variants: ("text" | "translation")[] = both ? ["text", "translation"] : ["text"]
      for (const key of variants) {
        const p = document.createElement("p")
        p.className = key === "translation" ? "text-slate-400" : live ? "is-live" : ""
        group.forEach((i, n) => {
          const span = document.createElement("span")
          span.className = "seg-span"
          span.dataset.i = String(i)
          span.dataset.seek = String(list[i].start)
          span.textContent = key === "translation" ? list[i].translation || list[i].text : list[i].text
          p.append(span)
          if (n < group.length - 1) p.append(" ")
        })
        row.append(p)
      }
      wrap.append(row)
    }
    return wrap
  }

  function renderTranscript() {
    if (!segments.length) {
      ui.body.innerHTML = `<p class="text-sm text-slate-500">${t.transcript.empty}</p>`
      ui.tools.hidden = true
      return
    }
    ui.tools.hidden = false
    ui.hint.hidden = false
    ui.hint.textContent = view === "timed" ? t.transcript.editHint : t.transcript.plainHint
    ui.meta.textContent = [
      fill(t.transcript.detected, { lang: name(sourceLang) }),
      formatTimestamp(duration, withHours()),
      fill(t.transcript.segments, { count: segments.length }),
    ].join(" · ")
    const scroll = ui.body.scrollTop
    ui.body.replaceChildren(view === "timed" ? renderTimed(segments) : renderPlain(segments))
    ui.body.scrollTop = scroll
    activeIndex = -1
    highlightActive()
    updateTranslationUi()
  }

  // View toggle
  document.querySelectorAll<HTMLInputElement>('input[name="view"]').forEach((input) =>
    input.addEventListener("change", () => {
      view = input.value as ViewMode
      if (running) scheduleLiveRender()
      else renderTranscript()
    }),
  )

  // Seek on timestamp / sentence click
  ui.body.addEventListener("click", (e) => {
    const target = (e.target as HTMLElement).closest<HTMLElement>("[data-seek]")
    if (!target || !player) return
    if (target.classList.contains("seg-span") && window.getSelection()?.toString()) return
    player.currentTime = Number(target.dataset.seek)
    void player.play().catch(() => {})
  })

  // Editing (timed view)
  ui.body.addEventListener("input", (e) => {
    const el = e.target as HTMLElement
    const i = Number(el.dataset.edit)
    if (!el.dataset.edit || !segments[i]) return
    segments[i].text = el.textContent?.replace(/\s+/g, " ").trim() ?? ""
    if (segments[i].translation !== undefined && !segments[i].stale) {
      segments[i].stale = true
      el.closest(".seg-row")?.classList.add("is-stale")
    }
    updateTranslationUi()
  })
  ui.body.addEventListener("keydown", (e) => {
    const el = e.target as HTMLElement
    if (el.dataset.edit && e.key === "Enter") {
      e.preventDefault()
      el.blur()
    }
  })

  // Active segment while playing
  let activeIndex = -1
  function highlightActive() {
    if (!player || !segments.length || running) return
    const time = player.currentTime
    let lo = 0
    let hi = segments.length - 1
    let found = -1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (segments[mid].start <= time) {
        found = mid
        lo = mid + 1
      } else hi = mid - 1
    }
    if (found >= 0 && time > segments[found].end + 1) found = -1
    if (found === activeIndex) return
    ui.body.querySelectorAll(".is-active").forEach((el) => el.classList.remove("is-active"))
    activeIndex = found
    if (found < 0) return
    const els = ui.body.querySelectorAll<HTMLElement>(`[data-i="${found}"]`)
    els.forEach((el) => el.classList.add("is-active"))
    if (!player.paused && !ui.body.contains(document.activeElement))
      els[0]?.scrollIntoView({ block: "nearest", behavior: "smooth" })
  }

  // ── Translation ──
  function staleCount() {
    return segments.filter((s) => s.stale).length
  }

  function updateTranslationUi() {
    const has = !!translationLang
    ui.showTranslationWrap.hidden = !has
    for (const value of ["translation", "both"]) {
      const option = ui.exportContent.querySelector<HTMLOptionElement>(`option[value="${value}"]`)!
      option.disabled = !has
    }
    if (!has) ui.exportContent.value = "original"
    const stale = staleCount()
    const sameTarget = ui.targetLang.value === translationLang
    ui.retranslate.hidden = !(has && stale > 0 && sameTarget)
    ui.retranslate.textContent = fill(t.translate.retranslate, { count: stale })
    ui.translate.disabled = translating
    ui.retranslate.disabled = translating
  }
  ui.targetLang.addEventListener("change", updateTranslationUi)
  ui.showTranslation.addEventListener("change", renderTranscript)

  function translationStatus(s: TranslationStatus) {
    const engine = t.translate.engines[s.engine]
    translateEngine = engine
    if (s.phase === "download")
      setTranslateStatus(
        fill(t.translate.downloading, { engine }) + (s.ratio != null ? ` ${Math.round(s.ratio * 100)}%` : ""),
      )
    else setTranslateStatus(fill(t.translate.working, { done: s.done, total: s.total }))
  }

  async function translateSegments(onlyStale: boolean) {
    if (!segments.length || translating) return
    const target = ui.targetLang.value
    const indices = segments
      .map((_, i) => i)
      .filter((i) => !onlyStale || segments[i].stale)
    if (!indices.length) return
    translating = true
    updateTranslationUi()
    try {
      const source = (LANGS as any)[sourceLang] ? sourceLang : "en"
      if (source === target) {
        indices.forEach((i) => {
          segments[i].translation = segments[i].text
          segments[i].stale = false
        })
        setTranslateStatus("")
      } else {
        const { texts, engine } = await translator.translate(
          indices.map((i) => segments[i].text),
          source,
          target,
          translationStatus,
        )
        indices.forEach((i, n) => {
          segments[i].translation = texts[n]
          segments[i].stale = false
        })
        setTranslateStatus(fill(t.translate.done, { engine: t.translate.engines[engine] }))
      }
      if (!onlyStale) {
        // A new target language replaces every translation.
        translationLang = target
      }
      ui.showTranslation.checked = true
    } catch (error: any) {
      console.error(error)
      setTranslateStatus(fill(t.translate.error, { message: error?.message || String(error) }), true)
    } finally {
      translating = false
      renderTranscript()
    }
  }
  ui.translate.addEventListener("click", () => void translateSegments(false))
  ui.retranslate.addEventListener("click", () => void translateSegments(true))

  // ── Export ──
  const exportContent = () => ui.exportContent.value as ExportContent
  const baseName = () => (file?.name ?? "transcript").replace(/\.[^.]+$/, "")
  const exportSuffix = () => {
    const content = exportContent()
    if (content === "translation") return `.${translationLang}`
    if (content === "both") return `.${sourceLang}-${translationLang}`
    return ""
  }

  function download(blob: Blob, filename: string) {
    const a = document.createElement("a")
    a.href = URL.createObjectURL(blob)
    a.download = filename
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000)
  }

  let copyTimer: ReturnType<typeof setTimeout> | undefined
  ui.copy.addEventListener("click", async () => {
    clearTimeout(copyTimer)
    ui.copyTip.textContent = ""
    let message = t.export.copied
    try {
      await navigator.clipboard.writeText(transcriptToText(segments, view, exportContent()))
    } catch {
      message = "✗"
    }
    requestAnimationFrame(() => (ui.copyTip.textContent = message))
    copyTimer = setTimeout(() => (ui.copyTip.textContent = ""), 2000)
  })

  ui.downloadTxt.addEventListener("click", () => {
    const text = transcriptToText(segments, view, exportContent())
    download(new Blob([text + "\n"], { type: "text/plain;charset=utf-8" }), `${baseName()}${exportSuffix()}.txt`)
  })

  ui.downloadDocx.addEventListener("click", async () => {
    ui.downloadDocx.disabled = true
    try {
      const { buildDocx } = await import("@/scripts/exportDocx.ts")
      const blob = await buildDocx({
        title: file?.name ?? "Transcript",
        segments,
        view,
        content: exportContent(),
        meta: [
          [t.export.docLanguage, name(sourceLang)],
          ...(exportContent() !== "original" && translationLang
            ? [[t.export.docTranslation, name(translationLang)] as [string, string]]
            : []),
          [t.export.docDuration, formatTimestamp(duration, withHours())],
          [t.export.docDate, new Date().toLocaleDateString(uiLang)],
        ],
      })
      download(blob, `${baseName()}${exportSuffix()}.docx`)
    } catch (error: any) {
      console.error(error)
      setTranslateStatus(error?.message || String(error), true)
    } finally {
      ui.downloadDocx.disabled = false
    }
  })

  // Nothing is saved: warn before leaving with a transcript on screen.
  window.addEventListener("beforeunload", (e) => {
    if (segments.length || running) e.preventDefault()
  })
}
