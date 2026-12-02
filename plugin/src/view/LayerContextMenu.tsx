/**
 * AlphainZ's ContextMenu, drawn in the window's body while it is open (menuLayer.tsx explains why). The bundler
 * puts this in place of `@beaver/agent-ui/primitives/ContextMenu` everywhere, shared components included: the
 * chat's eye and ⋯ menus and an answer's More menu (MenuButton), a chip's right-click menu.
 */
import React from 'react';
import SharedContextMenu, { type ContextMenuProps } from '@beaver/agent-ui/primitives/ContextMenu';
import { inMenuLayer } from './menuLayer';

export type { ContextMenuProps, MenuItem, MenuPosition } from '@beaver/agent-ui/primitives/ContextMenu';

// The shared menu draws nothing while closed either; mounted only while open, it starts each time from where it is
// opened.
const ContextMenu: React.FC<ContextMenuProps> = (props) => (props.isOpen ? inMenuLayer(<SharedContextMenu {...props} />) : null);

export default ContextMenu;
