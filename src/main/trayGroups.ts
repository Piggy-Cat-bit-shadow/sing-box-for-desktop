import type { MenuItemConstructorOptions } from "electron";

import type { Group } from "../shared/gen/daemon/started_service_pb";
import type { DesktopMessageKey } from "../shared/translations";
import { urlTestResult } from "../shared/urlTest";
import type { TraySelection } from "./traySelection";

export interface TrayGroupActions {
  urlTest(outboundTag: string): void;
  closeAllConnections(): void;
}

/**
 * The native tray's Groups submenu.
 *
 * Kept free of Electron imports (the menu option type is type-only) so the real click handlers
 * can be exercised with the real TraySelection and controlled promises. The radio state reads
 * the ledger for the current instance scope: pending attempts of a retired Box are cleared by
 * adoptScope and can never pin a radio after a reload.
 */
export function buildGroupsSubmenu(
  groups: Group[],
  translate: (key: DesktopMessageKey) => string,
  selection: TraySelection,
  currentScope: () => string,
  actions: TrayGroupActions,
): MenuItemConstructorOptions[] {
  const menuScope = currentScope();
  selection.adoptScope(menuScope);
  const selectableGroups = groups.filter((group) => group.selectable);
  const items: MenuItemConstructorOptions[] = [
    {
      label: translate("URLTest All"),
      click: () => {
        for (const group of selectableGroups) {
          actions.urlTest(group.tag);
        }
      },
    },
    {
      label: translate("Close All Connections"),
      click: () => actions.closeAllConnections(),
    },
    { type: "separator" },
  ];
  for (const group of selectableGroups) {
    items.push({
      label: group.tag,
      submenu: [
        {
          label: translate("URLTest"),
          click: () => actions.urlTest(group.tag),
        },
        { type: "separator" },
        ...group.items.map((item) => {
          const result = urlTestResult(item.urlTestDelay, item.urlTestTime, translate("Timeout"));
          const pending = selection.pendingSelection(group.tag);
          return {
            label: result.tested ? `${item.tag} (${result.text})` : item.tag,
            type: "radio" as const,
            checked: pending !== null ? pending.outboundTag === item.tag : item.tag === group.selected,
            click: () => {
              // A native menu can outlive the rebuild that replaced it (an already-open menu
              // keeps the template it was built from). Resolve the scope at click time and
              // refuse a handler whose menu belongs to a retired Box: it must not move the
              // shared ledger backwards or send the old Box's member as a new-scope request.
              const scope = currentScope();
              if (scope !== menuScope) {
                return;
              }
              selection.select(group.tag, item.tag, scope);
            },
          };
        }),
      ],
    });
  }
  return items;
}
