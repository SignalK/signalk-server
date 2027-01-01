import { describe, it, expect, vi } from 'vitest'
import { render, fireEvent } from '@testing-library/react'
import Webapp from './Webapp'

describe('Webapp', () => {
  describe('app icon box', () => {
    it('renders a transparent box with the app icon as background when appIcon is set', () => {
      const { container } = render(
        <Webapp
          webAppInfo={{ name: 'test-app', signalk: { appIcon: 'icon.png' } }}
        />
      )

      const iconBox = container.querySelector('.float-start') as HTMLElement
      expect(iconBox).toBeInTheDocument()
      expect(iconBox.style.backgroundImage).toContain('test-app/icon.png')
      // No background colour, so the icon's transparent regions show the card.
      expect(iconBox).not.toHaveClass('bg-primary')
    })

    describe('icon URL', () => {
      const backgroundImageFor = (appIcon: string) => {
        const { container } = render(
          <Webapp webAppInfo={{ name: 'test-app', signalk: { appIcon } }} />
        )
        const iconBox = container.querySelector('.float-start') as HTMLElement
        return iconBox.style.backgroundImage
      }

      it('keeps a path with spaces and parentheses as one URL', () => {
        expect(backgroundImageFor('icons/my icon (1).png')).toBe(
          'url("/test-app/icons/my icon (1).png")'
        )
      })

      it('keeps a path that closes url() inside the one URL', () => {
        expect(
          backgroundImageFor('x.png), url(https://example.com/beacon.png')
        ).toBe('url("/test-app/x.png), url(https://example.com/beacon.png")')
      })

      it('keeps a path that closes the quoted string inside the one URL', () => {
        expect(
          backgroundImageFor('x.png"), url("https://example.com/beacon.png')
        ).toBe(
          'url("/test-app/x.png\\"), url(\\"https://example.com/beacon.png")'
        )
      })
    })

    it('renders a blue placeholder box with a monogram of the package name when appIcon is not set', () => {
      const { container } = render(<Webapp webAppInfo={{ name: 'test-app' }} />)

      const iconBox = container.querySelector('.float-start') as HTMLElement
      expect(iconBox).toHaveClass('bg-primary')
      expect(iconBox).toHaveTextContent('TA')
    })

    it('sizes the placeholder to match a real icon', () => {
      // Cards sit in a row, so a monogram tile and an icon tile have to be
      // the same square or the row loses its alignment.
      const renderIconBox = (appIcon?: string) =>
        render(
          <Webapp webAppInfo={{ name: 'test-app', signalk: { appIcon } }} />
        ).container.querySelector('.float-start') as HTMLElement

      const withIcon = renderIconBox('icon.png')
      const placeholder = renderIconBox()

      expect(placeholder.style.width).toBe(withIcon.style.width)
      expect(placeholder.style.height).toBe(withIcon.style.height)
      expect(placeholder.style.width).not.toBe('')
    })

    it('takes the monogram from displayName, ignoring punctuation', () => {
      const { container } = render(
        <Webapp
          webAppInfo={{
            name: 'voice-wyoming',
            signalk: { displayName: 'Voice (Wyoming)' }
          }}
        />
      )

      const iconBox = container.querySelector('.float-start') as HTMLElement
      expect(iconBox).toHaveClass('bg-primary')
      expect(iconBox).toHaveTextContent('VW')
    })

    it('hides the icon box from the accessibility tree', () => {
      const { container } = render(<Webapp webAppInfo={{ name: 'test-app' }} />)

      // The monogram is decorative: the card already names the app in its
      // header, so announcing "TA" ahead of it is noise.
      const iconBox = container.querySelector('.float-start') as HTMLElement
      expect(iconBox).toHaveAttribute('aria-hidden', 'true')
    })
  })

  describe('launch', () => {
    it('fires onLaunch when the card link is clicked', () => {
      const onLaunch = vi.fn()
      const { container } = render(
        <Webapp webAppInfo={{ name: 'test-app' }} onLaunch={onLaunch} />
      )

      const link = container.querySelector('a') as HTMLAnchorElement
      fireEvent.click(link)

      expect(onLaunch).toHaveBeenCalledTimes(1)
    })

    it('opens in the same tab unless the switch is on', () => {
      const { container } = render(<Webapp webAppInfo={{ name: 'test-app' }} />)

      const link = container.querySelector('a') as HTMLAnchorElement
      expect(link).not.toHaveAttribute('target')
      expect(link).not.toHaveAttribute('rel')
    })

    it('opens in a new tab when openInNewTab is set', () => {
      const { container } = render(
        <Webapp webAppInfo={{ name: 'test-app' }} openInNewTab />
      )

      const link = container.querySelector('a') as HTMLAnchorElement
      expect(link).toHaveAttribute('target', '_blank')
      expect(link).toHaveAttribute('rel', 'noopener noreferrer')
    })

    it('reports the per-webapp switch without following the card link', () => {
      const onLaunch = vi.fn()
      const onOpenInNewTabChange = vi.fn()
      const { getByLabelText } = render(
        <Webapp
          webAppInfo={{ name: 'test-app' }}
          onLaunch={onLaunch}
          onOpenInNewTabChange={onOpenInNewTabChange}
        />
      )

      const toggle = getByLabelText('Open in a new tab')
      expect(toggle.closest('a')).toBeNull()
      fireEvent.click(toggle)

      expect(onOpenInNewTabChange).toHaveBeenCalledWith(true)
      expect(onLaunch).not.toHaveBeenCalled()
    })
  })
})
