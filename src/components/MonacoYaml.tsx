import { useEffect, useRef } from 'react'
import monaco from '../editor/monacoSetup'
import { monacoThemeId } from '../lib/theme'
import { getResolvedTheme, subscribeTheme } from '../lib/themeStore'
import { matchShortcut } from '../lib/keybindings'

interface MonacoYamlProps {
  value: string
  readOnly: boolean
  /** Pin the enclosing keys to the top while scrolling (the shared editor pref). */
  stickyScroll: boolean
  /** One viewport of room after the last line, so the tail can scroll to the top. */
  scrollBeyondLastLine: boolean
  /** Fired for user edits only (not for an external value replacement). */
  onChange: (value: string) => void
  /** Ctrl/Cmd+S, the same shortcut the file editor uses to save. */
  onSave: () => void
}

/**
 * A YAML surface built on Monaco: syntax highlighting, folding, search and line
 * numbers for the Kubernetes manifest tab, in both the read and the edit state
 * (`readOnly` is the switch, so entering edit mode does not rebuild the model or
 * lose the scroll position).
 *
 * The tab owns the value — App keeps the draft across tab switches — so this
 * component is a controlled surface: external changes replace the model text,
 * user edits report upward through `onChange`.
 */
export function MonacoYaml({
  value,
  readOnly,
  stickyScroll,
  scrollBeyondLastLine,
  onChange,
  onSave,
}: MonacoYamlProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null)
  // Guards the model-sync effect: its `setValue` also fires the change handler,
  // which would echo the same text back up as a user edit.
  const suppressRef = useRef(false)
  const handlersRef = useRef({ onChange, onSave, readOnly })
  handlersRef.current = { onChange, onSave, readOnly }

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const editor = monaco.editor.create(host, {
      value,
      language: 'yaml',
      // Built-in Monaco light/dark themes — see src/lib/theme.ts.
      theme: monacoThemeId(getResolvedTheme()),
      automaticLayout: true,
      fontSize: 12,
      lineNumbers: 'on',
      lineNumbersMinChars: 3,
      lineDecorationsWidth: 8,
      minimap: { enabled: false },
      // Room after the last line: without it Monaco pins the tail to the bottom
      // edge and the last line can never be scrolled up to the top.
      scrollBeyondLastLine,
      // Pin the enclosing keys to the top of the viewport while a long manifest is
      // scrolled — the same shared pref the file editor's toolbar toggles.
      stickyScroll: { enabled: stickyScroll },
      // Manifests keep their own line structure: no soft wrap, scroll sideways.
      wordWrap: 'off',
      readOnly,
      folding: true,
      padding: { top: 8, bottom: 8 },
      scrollbar: { verticalScrollbarSize: 8, horizontalScrollbarSize: 8 },
      // YAML is indentation-sensitive; a real tab is ambiguous in a model file.
      insertSpaces: true,
      tabSize: 2,
    })
    editorRef.current = editor

    const sub = editor.onDidChangeModelContent(() => {
      if (suppressRef.current) return
      if (handlersRef.current.readOnly) return
      handlersRef.current.onChange(editor.getValue())
    })

    const node = editor.getDomNode()
    const onKey = (e: KeyboardEvent) => {
      if (!matchShortcut(e, 'saveFile')) return
      e.preventDefault()
      e.stopPropagation()
      handlersRef.current.onSave()
    }
    node?.addEventListener('keydown', onKey, true)

    // Monaco keeps its palette in JS, not CSS, so the theme has to be pushed.
    const unsubTheme = subscribeTheme(() => {
      monaco.editor.setTheme(monacoThemeId(getResolvedTheme()))
    })

    return () => {
      node?.removeEventListener('keydown', onKey, true)
      sub.dispose()
      unsubTheme()
      editor.dispose()
      editorRef.current = null
    }
    // Created once per mount; `value` / `readOnly` are synced by the effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // A fresh read (or Cancel / Apply) replaces the model text. User edits arrive here
  // as the same string the model already holds, so the compare is what keeps typing
  // from resetting the caret on every keystroke.
  useEffect(() => {
    const editor = editorRef.current
    const model = editor?.getModel()
    if (!editor || !model) return
    if (model.getValue() === value) return
    suppressRef.current = true
    model.setValue(value)
    suppressRef.current = false
  }, [value])

  // Read-only follows the tab's edit mode; entering edit puts the caret in the text.
  useEffect(() => {
    const editor = editorRef.current
    if (!editor) return
    editor.updateOptions({ readOnly })
    if (!readOnly) editor.focus()
  }, [readOnly])

  // The toggle in the tab toolbar flips the shared pref; Monaco keeps its own copy
  // of the option and has to be told.
  useEffect(() => {
    editorRef.current?.updateOptions({ stickyScroll: { enabled: stickyScroll } })
  }, [stickyScroll])

  // Same for the tail room: turning it off in the file editor applies here too.
  useEffect(() => {
    editorRef.current?.updateOptions({ scrollBeyondLastLine })
  }, [scrollBeyondLastLine])

  return <div className="k8s-yaml-monaco" ref={hostRef} />
}
