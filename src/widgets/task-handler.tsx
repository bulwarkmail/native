// Entry point of the headless task react-native-android-widget starts for
// every widget event (added, periodic update, resize, removed, tap). It can
// run in a cold JS runtime with no UI, so it only touches the stored snapshot
// and the widgets' own JMAP code.

import type { WidgetTaskHandlerProps } from 'react-native-android-widget';
import { handleWidgetAction } from './actions';
import { refreshSnapshot } from './build';
import { removeLocal } from './local-state';
import { drawOne, invalidatePlacedCache, MULTI_ACCOUNT_WIDGETS, redrawAll } from './render';
import { loadSnapshot } from './snapshot';

/** A snapshot younger than this is drawn as it is; older ones trigger a fetch. */
const FRESH_MS = 5 * 60 * 1000;

export async function widgetTaskHandler(props: WidgetTaskHandlerProps): Promise<void> {
  const { widgetInfo, widgetAction, clickAction, clickActionData, renderWidget } = props;
  const name = widgetInfo.widgetName;

  switch (widgetAction) {
    case 'WIDGET_ADDED':
    case 'WIDGET_UPDATE':
    case 'WIDGET_RESIZED': {
      if (widgetAction === 'WIDGET_ADDED') invalidatePlacedCache();
      renderWidget(await drawOne(name, widgetInfo));
      if (widgetAction === 'WIDGET_RESIZED') return;
      const stored = await loadSnapshot();
      const addedMultiAccount = widgetAction === 'WIDGET_ADDED' && MULTI_ACCOUNT_WIDGETS.includes(name);
      if (!addedMultiAccount && stored && Date.now() - stored.generatedAt < FRESH_MS) return;
      // Every placed widget gets its own periodic update; they share one
      // refresh (see refreshSnapshot) and the redraws that follow collapse.
      // Adding a multi-account widget must run after any in-flight single-account
      // refresh rather than joining it.
      await refreshSnapshot(addedMultiAccount ? { after: 'change' } : undefined);
      await redrawAll();
      return;
    }

    case 'WIDGET_DELETED':
      invalidatePlacedCache();
      await removeLocal(widgetInfo.widgetId);
      return;

    case 'WIDGET_CLICK':
      if (clickAction) await handleWidgetAction(clickAction, clickActionData ?? {}, widgetInfo.widgetId);
      return;

    default:
      return;
  }
}
