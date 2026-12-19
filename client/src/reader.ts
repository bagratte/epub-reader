import '../../vendor/foliate-js/view.js'
// Registers <foliate-continuous>. The `renderer` attribute set below selects
// it; see the pluggableRenderer plugin in vite.config.ts for how view.js is
// taught to honour that attribute at all.
import './continuous.ts'
import { FootnoteHandler } from '../../vendor/foliate-js/footnotes.js'
import { contentCSS, type Settings } from './settings.ts'

export interface Relocation {
  cfi: string
  fraction: number
  label: string
  /** TOC href of the section now on screen, for highlighting the contents list. */
  tocHref?: string
}

export interface TocEntry {
  label: string
  href?: string
  subitems?: TocEntry[]
}

export interface SearchHit {
  cfi: string
  excerpt: { pre: string; match: string; post: string }
}

export interface SearchGroup {
  label: string
  hits: SearchHit[]
}

/**
 * Thin typed wrapper over <foliate-view>, which ships no types and has a few
 * sharp edges (see CLAUDE.md). Everything the app touches goes through here.
 */
/**
 * foliate's own default for `--_max-inline-size`: the widest a text column
 * gets, and in paginated mode the divisor deciding how many columns fit.
 */
const MEASURE_PX = 720

/** Large enough that the cap never binds, so `gap` alone sets the margins. */
const UNCAPPED_MEASURE = 100_000

/**
 * The note popover shows a fragment cut out of a chapter, so the spacing the
 * book gave it there — a heading set in from the left, a margin above it to
 * part it from the previous note — is only padding in a box this small.
 */
const NOTE_CSS = `
  body > :first-child { margin-block-start: 0 !important; margin-inline: 0 !important; }
  body > :first-child > :first-child { margin-block-start: 0 !important; }
  body > :last-child { margin-block-end: 0 !important; }
  body > :last-child > :last-child { margin-block-end: 0 !important; }
`

/** The tallest a note popover grows before it scrolls instead. */
const NOTE_MAX_HEIGHT = '40vh'

/**
 * An element's box inside a book's iframe, in the host window's coordinates.
 * The iframe sits in closed shadow roots, but `frameElement` still reaches it
 * from inside — the frame is same-origin — and its rect already reflects the
 * paginator's column offset or the continuous renderer's scroll.
 */
function screenRect(el: Element | undefined): DOMRect | undefined {
  const frame = el?.ownerDocument?.defaultView?.frameElement
  if (!el || !frame) return undefined
  const f = frame.getBoundingClientRect()
  const r = el.getBoundingClientRect()
  return new DOMRect(f.left + r.left, f.top + r.top, r.width, r.height)
}

export class Reader {
  #view: any
  #onRelocate?: (r: Relocation) => void
  #onDocument?: (doc: Document) => void
  #onHistory?: () => void
  #footnotes = new FootnoteHandler()
  /** foliate's close() is not idempotent — Paginator.destroy() nulls its own
   *  view and then dereferences it on a second call. Track state ourselves. */
  #opened = false
  /** Kept so a change of flow can re-open the book with the other renderer. */
  #file?: File
  #continuous = false
  #lastCfi?: string
  /** Last applied, so a footnote popover can match the page it opened over. */
  #settings?: Settings
  /** Where the last followed link sits on screen, so its note can open by it. */
  #noteAnchor?: DOMRect

  constructor(
    element: Element,
    onFootnote: (view: HTMLElement, anchor?: DOMRect) => void,
  ) {
    this.#view = element

    this.#view.addEventListener('relocate', (e: CustomEvent) => {
      const { cfi, fraction, tocItem } = e.detail
      this.#lastCfi = cfi
      this.#onRelocate?.({
        cfi, fraction,
        label: tocItem?.label ?? '',
        tocHref: tocItem?.href,
      })
    })

    // Footnote links open in place rather than navigating away from the page.
    this.#view.addEventListener('link', (e: CustomEvent) => {
      this.#noteAnchor = screenRect(e.detail.a)
      this.#footnotes.handle(this.#view.book, e)?.catch(() => {
        // Not a footnote after all, or it wouldn't resolve — let it navigate.
        this.#view.goTo(e.detail.href).catch(() => {})
      })
    })
    // 'before-render' is the one that matters: the popover's view is created
    // detached, and a detached paginator never renders. foliate fires this so
    // the host can attach it first. Listening only to 'render' means the
    // promise never settles and the note silently never opens.
    this.#footnotes.addEventListener('before-render', (e: Event) => {
      const view = (e as CustomEvent).detail.view
      // The note gets a paginator of its own with foliate's defaults: 48px
      // above and below, in a popover 9rem tall. That leaves room for about
      // one line, so a note's heading pushed its text onto a second page
      // nobody can turn to. Scroll it instead, with no margin of foliate's
      // own — the popover's padding is the only inset, so it is even on every
      // side — and in the reader's own type and colours.
      const r = view.renderer
      r.setAttribute('flow', 'scrolled')
      r.setAttribute('margin', '0px')
      r.setAttribute('gap', '0%')
      if (this.#settings) r.setStyles?.(contentCSS(this.#settings) + NOTE_CSS)
      onFootnote(view, this.#noteAnchor)
    })
    // 'render' comes once the note has been cut out of its chapter, so its
    // document now holds the note alone: fit the popover to it, rather than
    // leaving a two-line note at the top of a box sized for a paragraph.
    // Observed, not measured once — a web font or an image arriving late
    // changes the height after the first layout.
    this.#footnotes.addEventListener('render', (e: Event) => {
      const { view, target } = (e as CustomEvent).detail
      const doc: Document | undefined =
        target?.ownerDocument ?? target?.startContainer?.ownerDocument
      const win = doc?.defaultView
      if (!doc || !win) return
      const fit = () => {
        const h = Math.ceil(doc.documentElement.getBoundingClientRect().height)
        if (h > 0) view.style.height = `min(${h}px, ${NOTE_MAX_HEIGHT})`
      }
      new win.ResizeObserver(fit).observe(doc.documentElement)
      fit()
    })

    // foliate records every navigation — links, contents, search — and keeps
    // the entry you are on up to date as you page or scroll, so going back
    // returns to the exact place left, not the top of that chapter.
    this.#view.history.addEventListener('index-change', () => this.#onHistory?.())

    // Events inside the book's iframe never reach the host document, so hand
    // each section's document out as it loads and let the host listen there.
    this.#view.addEventListener('load', (e: CustomEvent) => {
      const doc = e.detail?.doc as Document | undefined
      if (doc) this.#onDocument?.(doc)
    })

    this.#view.addEventListener('external-link', (e: CustomEvent) => {
      // Opening arbitrary URLs from an untrusted book is not something we do.
      e.preventDefault()
    })
  }

  async open(file: File, settings: Settings, start?: string) {
    // foliate's open() appends a renderer without removing the previous one,
    // so reusing a view across books stacks paginators: each keeps the old
    // book's iframe alive and still fires `relocate` on resize, for the wrong
    // book. close() is foliate's own teardown; it just never calls it itself.
    this.close()

    this.#file = file
    // The renderer is created inside view.open(), so the choice has to be made
    // before it — foliate reads this attribute once and never again.
    this.#continuous = settings.flow === 'scrolled'
    if (this.#continuous) this.#view.setAttribute('renderer', 'foliate-continuous')
    else this.#view.removeAttribute('renderer')

    await this.#view.open(file)
    this.#opened = true
    this.applySettings(settings)

    // The paginator loads nothing until told to. Without this the view stays
    // blank with no error — foliate's own demo does the same thing. Going
    // straight to a saved position counts, and avoids rendering page one only
    // to jump away from it.
    if (start) {
      try {
        await this.#view.goTo(start)
        return
      } catch {
        // A CFI stops resolving if the file was replaced. Fall back to the
        // start rather than showing nothing.
      }
    }
    // Only goTo() records a history entry, so starting from the top leaves
    // none: the first jump would then have nothing to go back to. foliate's
    // own init() seeds it the same way.
    this.#view.history.pushState(0)
    // The paginator renders nothing until told to; the continuous renderer
    // starts itself at section 0, and a next() here would scroll off it.
    if (!this.#continuous) this.#view.renderer.next()
  }

  /**
   * Safe to call while a book is open; foliate re-renders in place — except
   * for a change of flow, which changes which renderer is needed. view.js
   * picks that once, in open(), so the book has to be re-opened. The CFI puts
   * the reader back where they were.
   */
  applySettings(settings: Settings) {
    this.#settings = settings
    const renderer = this.#view.renderer
    if (!renderer) return

    if (this.#opened && (settings.flow === 'scrolled') !== this.#continuous) {
      void this.#swapRenderer(settings)
      return
    }

    renderer.setAttribute('flow', settings.flow)
    renderer.setAttribute('margin', `${settings.margin}px`)
    // `margin` is vertical only — `gap` is what moves the left and right edges.
    renderer.setAttribute('gap', `${settings.gap}%`)
    renderer.setAttribute('max-column-count', String(settings.maxColumns))
    // Scrolled mode otherwise caps the text at --_max-inline-size and centres
    // it, so on a wide window that cap sets the side whitespace and `gap` is
    // swallowed whole — the horizontal control appears to do nothing until the
    // window is narrow enough that gap beats the cap. Lift it here so `gap`
    // governs; paginated mode keeps it, where it also decides how many columns
    // fit across the view.
    renderer.setAttribute(
      'max-inline-size',
      settings.flow === 'scrolled' ? `${UNCAPPED_MEASURE}px` : `${MEASURE_PX}px`,
    )
    renderer.setStyles?.(contentCSS(settings))
  }

  async #swapRenderer(settings: Settings) {
    const file = this.#file
    if (!file) return
    try {
      await this.open(file, settings, this.#lastCfi)
    } catch {
      // Nothing useful to do here — the book is already loaded once, and a
      // failure leaves the previous renderer torn down. Surfacing it would
      // need a channel this class does not have.
    }
  }

  onRelocate(fn: (r: Relocation) => void) {
    this.#onRelocate = fn
  }

  /**
   * Each section's document as it loads. The host's only way to observe what
   * happens inside the book — nothing in there bubbles out of the iframe.
   */
  onDocument(fn: (doc: Document) => void) {
    this.#onDocument = fn
  }

  get toc(): TocEntry[] {
    return this.#view.book?.toc ?? []
  }

  get metadata() {
    return this.#view.book?.metadata
  }

  /**
   * Streams grouped hits so the panel can fill in as the book is scanned —
   * a full-book search on a long novel takes a noticeable moment.
   */
  async *search(query: string): AsyncGenerator<SearchGroup | { progress: number }> {
    for await (const result of this.#view.search({ query, scope: 'book' })) {
      if (result === 'done') return
      if ('progress' in result) yield { progress: result.progress }
      else if (result.subitems) yield { label: result.label, hits: result.subitems }
    }
  }

  clearSearch() { this.#view.clearSearch?.() }

  /** Direction-aware: in an RTL book these swap. Use for left/right controls. */
  goLeft() { return this.#view.goLeft() }
  goRight() { return this.#view.goRight() }

  goTo(target: string) { return this.#view.goTo(target) }

  /** Called whenever back/forward availability may have changed. */
  onHistory(fn: () => void) {
    this.#onHistory = fn
  }

  get canGoBack(): boolean { return this.#opened && this.#view.history.canGoBack }
  get canGoForward(): boolean { return this.#opened && this.#view.history.canGoForward }
  back() { this.#view.history.back() }
  forward() { this.#view.history.forward() }

  /** Frees the book's iframe and listeners. Safe to call when nothing is open. */
  close() {
    if (!this.#opened) return
    this.#opened = false
    this.#view.close()
  }
}
