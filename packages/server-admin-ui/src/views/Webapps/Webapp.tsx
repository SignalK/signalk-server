import { ReactNode, useId } from 'react'
import Card from 'react-bootstrap/Card'
import Form from 'react-bootstrap/Form'
import classNames from 'classnames'
import { monogramFor } from '../../utils/monogram'
import { toSafeModuleId } from './dynamicutilities'

const ICON_BOX_SIZE = '72px'
// Match the Appstore's PluginIcon so a webapp tile and a plugin tile read
// as the same mark.
const ICON_BORDER_RADIUS = 8
const HEADER_MAX_LINES = 1
const DESCRIPTION_MAX_LINES = 3
const TEXT_LINE_HEIGHT = 1.4

// Clamp to a fixed number of lines, ellipsising whatever overflows. The line
// box is also *reserved*: the height is spelled out rather than left to the
// content, so a card with a one-line description is exactly as tall as one
// with an overflowing description.
function clampToLines(lines: number): React.CSSProperties {
  return {
    display: '-webkit-box',
    WebkitBoxOrient: 'vertical',
    WebkitLineClamp: lines,
    overflow: 'hidden',
    lineHeight: TEXT_LINE_HEIGHT,
    height: `${lines * TEXT_LINE_HEIGHT}em`
  }
}

const headerStyle = clampToLines(HEADER_MAX_LINES)
const descriptionStyle = clampToLines(DESCRIPTION_MAX_LINES)

// The icon path comes from the webapp's package.json and may contain spaces,
// parentheses or quotes. Quoting the url() keeps it one token; a quoted CSS
// string only ends at an unescaped quote or newline, so those and the
// backslash are written as CSS hex escapes.
function cssUrl(url: string): string {
  const escaped = url.replace(
    /["\\\n\r\f]/g,
    (c) => `\\${c.charCodeAt(0).toString(16)} `
  )
  return `url("${escaped}")`
}

interface SignalKInfo {
  displayName?: string
  appIcon?: string
}

interface WebAppInfo {
  name: string
  description?: string
  keywords?: string[]
  signalk?: SignalKInfo
}

interface WebappProps {
  webAppInfo: WebAppInfo
  onLaunch?: () => void
  openInNewTab?: boolean
  onOpenInNewTabChange?: (openInNewTab: boolean) => void
  children?: ReactNode
}

export function urlToWebapp(webAppInfo: WebAppInfo): string {
  return webAppInfo.keywords?.includes('signalk-embeddable-webapp')
    ? `/admin/#/e/${toSafeModuleId(webAppInfo.name)}`
    : `/${webAppInfo.name}/`
}

export default function Webapp({
  webAppInfo,
  onLaunch,
  openInNewTab = false,
  onOpenInNewTabChange,
  ...attributes
}: WebappProps) {
  const padding = { card: 'p-3', icon: 'p-3' }

  const card = {
    style: 'clearfix',
    color: 'primary'
  }

  const leadStyle = 'h5 mb-0'
  const lead = {
    style: leadStyle,
    color: card.color,
    classes: classNames(leadStyle, 'text-' + card.color, 'text-capitalize')
  }
  const header = webAppInfo?.signalk?.displayName || webAppInfo.name
  const url = urlToWebapp(webAppInfo)
  const appIcon = webAppInfo?.signalk?.appIcon
  const displayName = webAppInfo?.signalk?.displayName

  const blockIcon = function () {
    // A real icon renders on a transparent box so the card shows through its
    // transparent areas; the primary colour is reserved for the placeholder.
    // text-white because the surrounding anchor would otherwise paint the
    // monogram in link blue, on blue.
    const classes = classNames(
      !appIcon && 'bg-primary text-white',
      padding.icon,
      'font-2xl me-3 float-start'
    )
    const style: React.CSSProperties = {
      backgroundSize: 'cover',
      backgroundImage: appIcon
        ? cssUrl(`/${webAppInfo.name}/${appIcon}`)
        : 'unset',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: ICON_BORDER_RADIUS,
      overflow: 'hidden',
      // Fixed square for the placeholder too, so a monogram tile lines up
      // with the real icons in the same row.
      width: ICON_BOX_SIZE,
      height: ICON_BOX_SIZE
    }
    return (
      <span aria-hidden="true" className={classes} style={style}>
        {!appIcon && monogramFor(webAppInfo.name, displayName)}
      </span>
    )
  }

  const switchId = useId()

  return (
    <div className="position-relative">
      <a
        href={url}
        onClick={onLaunch}
        {...(openInNewTab
          ? { target: '_blank', rel: 'noopener noreferrer' }
          : {})}
      >
        <Card>
          <Card.Body
            className={card.style}
            style={
              onOpenInNewTabChange ? { paddingBottom: '2.25rem' } : undefined
            }
            {...attributes}
          >
            {blockIcon()}
            <div className={lead.classes} style={headerStyle}>
              {header}
            </div>
            <div className="text-muted font-xs" style={descriptionStyle}>
              {webAppInfo.description}
            </div>
          </Card.Body>
        </Card>
      </a>
      {onOpenInNewTabChange && (
        <Form.Check
          type="switch"
          id={switchId}
          className="position-absolute"
          style={{ bottom: '0.5rem', right: '1.25rem' }}
          checked={openInNewTab}
          onChange={(e) => onOpenInNewTabChange(e.target.checked)}
          label="Open in a new tab"
        />
      )}
    </div>
  )
}
