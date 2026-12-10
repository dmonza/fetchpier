/**
 * The environment editor's notice naming the folders the listing could not use
 * (ISS-0405): folders whose config.json cannot be read, and folders sharing an id.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

vi.mock('react-i18next', () => ({
  useTranslation: (): { t: (k: string, opts?: Record<string, unknown>) => string } => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key
  })
}))

import { EnvironmentListNotice } from './EnvironmentListNotice'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

function render(props: React.ComponentProps<typeof EnvironmentListNotice>): void {
  act(() => root.render(<EnvironmentListNotice {...props} />))
}

function lines(): string[] {
  return [...container.querySelectorAll('li')].map((li) => li.textContent ?? '')
}

describe('EnvironmentListNotice (ISS-0405)', () => {
  it('renders nothing when the listing reported nothing', () => {
    render({ unreadable: [], duplicates: [] })
    expect(container.innerHTML).toBe('')
  })

  it('names each unreadable folder on its own line, as a status that does not interrupt', () => {
    render({ unreadable: [{ folder: 'prod' }, { folder: 'qa' }], duplicates: [] })
    const notice = container.querySelector('[role="status"]')
    expect(notice).not.toBeNull()
    expect(notice?.textContent).toContain('environment.listNotice.title')
    expect(notice?.textContent).toContain('environment.listNotice.reloadHint')
    expect(lines()).toEqual([
      'environment.listNotice.unreadable:{"folder":"prod"}',
      'environment.listNotice.unreadable:{"folder":"qa"}'
    ])
  })

  it('names every folder of each shared id on one line per id', () => {
    render({
      unreadable: [],
      duplicates: [
        { id: 'a', folders: ['dev', 'dev-copy', 'dev-old'] },
        { id: 'b', folders: ['prod', 'prod-2'] }
      ]
    })
    expect(lines()).toEqual([
      'environment.listNotice.sharedId:{"folders":"dev, dev-copy, dev-old"}',
      'environment.listNotice.sharedId:{"folders":"prod, prod-2"}'
    ])
  })

  it('lists unreadable folders before shared ids when both are reported', () => {
    render({ unreadable: [{ folder: 'prod' }], duplicates: [{ id: 'a', folders: ['x', 'y'] }] })
    expect(lines()).toHaveLength(2)
    expect(lines()[0]).toContain('unreadable')
    expect(lines()[1]).toContain('sharedId')
  })
})
