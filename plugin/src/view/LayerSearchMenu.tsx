/**
 * AlphainZ's SearchMenu, drawn in the window's body while it is open (menuLayer.tsx explains why). The bundler
 * puts this in place of `@beaver/agent-ui/primitives/SearchMenu` everywhere: the "@" Add Sources menu, the
 * folder picker in Settings → Note search.
 */
import React from 'react';
import SharedSearchMenu, { type SearchMenuProps } from '@beaver/agent-ui/primitives/SearchMenu';
import { inMenuLayer } from './menuLayer';

export type { MenuPosition, SearchMenuCloseReason, SearchMenuItem, SearchMenuProps } from '@beaver/agent-ui/primitives/SearchMenu';

// A caller's own portal (`portalContainer`) is honoured as the shared menu does it; AlphainO passes none.
const SearchMenu: React.FC<SearchMenuProps> = (props) =>
    !props.isOpen ? null : props.portalContainer ? <SharedSearchMenu {...props} /> : inMenuLayer(<SharedSearchMenu {...props} />);

export default SearchMenu;
