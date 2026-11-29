import { test, expect } from './helpers/fixtures'
import { classifyFsError, isTransientFsError } from '../../src/lib/fsError'

// Container file listings are implemented by running `sh -c` inside the target, so
// the failure shapes come straight from the daemon. The classifier decides both the
// card's wording and whether the first-load retry may run at all.

const DOCKER_NO_SHELL =
  'Failed to list directory: error: Internal error occurred: error executing command in container: failed to exec in container: failed to start exec "8d35c096674": OCI runtime exec failed: exec failed: unable to start container process: exec: "sh": executable file not found in $PATH'

const OCI_NO_SHELL =
  'Failed to list directory: error: Internal error occurred: error executing command in container: failed to exec in container: failed to start exec "8d35": OCI runtime exec failed: exec failed: unable to start container process: exec: "/bin/sh": stat /bin/sh: no such file or directory'

test('both no-shell shapes are recognised and never retried', () => {
  for (const message of [DOCKER_NO_SHELL, OCI_NO_SHELL]) {
    expect(classifyFsError(message)).toBe('noShell')
    expect(isTransientFsError(message)).toBe(false)
  }
})

test('permission failures are permanent', () => {
  const denied = 'Failed to list directory: ls: cannot open directory /root: Permission denied'
  expect(classifyFsError(denied)).toBe('permission')
  expect(isTransientFsError(denied)).toBe(false)
})

test('a connection that is still opening is retried', () => {
  const closed = 'Failed to list files: channel is closed'
  expect(classifyFsError(closed)).toBe('connection')
  expect(isTransientFsError(closed)).toBe(true)
})

test('an unknown failure keeps the bounded retry', () => {
  const odd = 'Failed to list directory: something unexpected happened'
  expect(classifyFsError(odd)).toBe('other')
  expect(isTransientFsError(odd)).toBe(true)
})

test('a missing path is not a missing shell, and waiting cannot help', () => {
  // The `cd` guard's wording also contains "No such file or directory"; only the
  // `exec:` / `stat` shape means the image has no shell.
  const missingDir = "sh: 0: cd: can't cd to /nope: No such file or directory"
  expect(classifyFsError(missingDir)).toBe('other')
  expect(isTransientFsError(missingDir)).toBe(false)
})
