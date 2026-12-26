import React from 'react'
import Badge from 'react-bootstrap/Badge'

interface SideloadBadgeProps {
  sideloaded?: { repo: string }
  className?: string
}

// Side-loaded code did not come through the App Store, so say where it did
// come from.
const SideloadBadge: React.FC<SideloadBadgeProps> = ({
  sideloaded,
  className
}) => {
  if (!sideloaded) return null
  return (
    <Badge
      bg="warning"
      text="dark"
      className={className}
      title={`Side-loaded from ${sideloaded.repo}`}
    >
      Side-loaded
    </Badge>
  )
}

export default SideloadBadge
