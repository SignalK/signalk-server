import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { getValueRenderer } from './ValueRenderers'
import type { MetaData } from '../../store'

const ratioRenderer = () => {
  const Renderer = getValueRenderer('tanks.fuel.main.currentLevel', {
    units: 'ratio'
  } as MetaData)
  if (!Renderer) {
    throw new Error('expected a renderer for ratio units')
  }
  return Renderer
}

describe('ratio value renderer', () => {
  it('renders a number as a percentage', () => {
    const Renderer = ratioRenderer()
    render(<Renderer value={0.42} />)
    expect(screen.getByText('42.00%')).toBeTruthy()
  })

  it('renders null as null, not 0.00%', () => {
    const Renderer = ratioRenderer()
    const { container } = render(<Renderer value={null} />)
    expect(container.textContent).toBe('null')
    expect(container.querySelector('meter')).toBeNull()
  })
})

describe('SimpleHTML value renderer', () => {
  const Renderer = getValueRenderer('test.value', {
    renderer: { name: 'SimpleHTML' }
  })

  if (!Renderer) {
    throw new Error('expected SimpleHTML renderer')
  }

  it('renders safe markup and substitutes the value as text', () => {
    const { container } = render(
      <Renderer
        value={'<strong>42 & "$&"</strong>'}
        html="<span title='{{value}}'><b>{{value}}</b></span>"
      />
    )
    expect(container.querySelector('b')?.textContent).toBe(
      '<strong>42 & "$&"</strong>'
    )
    expect(container.querySelector('span')?.title).toBe(
      '<strong>42 & "$&"</strong>'
    )
    expect(container.querySelector('strong')).toBeNull()
  })

  it('removes active content from the template', () => {
    const { container } = render(
      <Renderer
        value="safe"
        html={
          '<span>{{value}}</span><iframe srcdoc="<script>top.alert(1)</script>"></iframe><img src="x" onerror="alert(1)"><a href="javascript:alert(1)">link</a>'
        }
      />
    )
    expect(container.querySelector('span')?.textContent).toBe('safe')
    expect(container.querySelector('iframe')).toBeNull()
    expect(container.querySelector('img')?.hasAttribute('onerror')).toBe(false)
    expect(container.querySelector('a')?.hasAttribute('href')).toBe(false)
  })

  it('does not interpret active content supplied as a value', () => {
    const value = '<iframe srcdoc="<script>top.alert(1)</script>"></iframe>'
    const { container } = render(
      <Renderer value={value} html="<span>{{value}}</span>" />
    )
    expect(container.querySelector('span')?.textContent).toBe(value)
    expect(container.querySelector('iframe')).toBeNull()
  })
})
