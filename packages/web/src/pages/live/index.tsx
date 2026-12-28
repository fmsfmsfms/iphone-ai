// Live Control: device panel | phone viewer | assistant, in three resizable
// panes whose layout is remembered. The two side panes can be hidden with the
// handles beside the phone. Shortcuts: R refresh, M manual control, T focus the
// type-text field, [ and ] hide or show the side panes; with the phone screen focused, the arrow keys
// flick (handled by the viewer's TouchSurface).

import './messages';

import { ChevronLeft, ChevronRight } from '@gravity-ui/icons';
import { Group, Panel, Separator, useDefaultLayout, usePanelRef, type PanelSize } from 'react-resizable-panels';
import { useRef, useState } from 'react';

import { IconButton } from '../../components/IconButton';
import { PhoneViewer } from '../../components/phone/PhoneViewer';
import { refreshScreen } from '../../components/phone/phone-actions';
import { isTypingTarget, openDialog, useWindowKeydown } from '../../lib/hotkeys';
import { useI18n } from '../../lib/i18n';
import { readJson, safeStorage, STORAGE_KEYS, writeJson } from '../../lib/storage';
import { appStore, setUi } from '../../state/store';
import { AssistantPanel } from './AssistantPanel';
import { DevicePanel } from './DevicePanel';
import { useManualControl } from './useManualControl';

function hasOpenDialog(): boolean {
  return openDialog() !== null;
}

const DEFAULT_WIDTHS = { device: 300, assistant: 380 };

/**
 * A side pane that can be hidden and comes back as wide as it was. (The library
 * forgets the width when the page is left and would use the smallest one.)
 */
function useSidePane(id: keyof typeof DEFAULT_WIDTHS) {
  const panelRef = usePanelRef();
  const [collapsed, setCollapsed] = useState(false);
  const show = () => {
    setCollapsed(false);
    const width = readJson<Partial<typeof DEFAULT_WIDTHS>>(STORAGE_KEYS.livePanelWidths, {})?.[id];
    panelRef.current?.resize(typeof width === 'number' && width > 0 ? width : DEFAULT_WIDTHS[id]);
  };
  const toggle = () => {
    const panel = panelRef.current;
    if (!panel) return;
    if (panel.isCollapsed()) return show();
    writeJson(STORAGE_KEYS.livePanelWidths, { ...readJson(STORAGE_KEYS.livePanelWidths, {}), [id]: Math.round(panel.getSize().inPixels) });
    panel.collapse();
  };
  const onResize = (size: PanelSize) => setCollapsed(size.inPixels < 1);
  return { panelRef, collapsed, show, toggle, onResize };
}

export default function LivePage() {
  const { t, dir, isRTL } = useI18n();
  const manual = useManualControl();
  const devicePane = useSidePane('device');
  const assistantPane = useSidePane('assistant');
  const typeFieldRef = useRef<HTMLInputElement>(null);
  const refreshing = useRef(false);
  const { defaultLayout, onLayoutChanged } = useDefaultLayout({ id: `live-control-${dir}`, storage: safeStorage });

  useWindowKeydown((e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
    if (isTypingTarget(e.target) || hasOpenDialog()) return;
    const key = e.key.toLowerCase();
    if (key === 'r') {
      e.preventDefault();
      if (refreshing.current || !(appStore.getState().session?.canControl ?? false)) return;
      refreshing.current = true;
      void refreshScreen().finally(() => {
        refreshing.current = false;
      });
    } else if (key === 'm') {
      e.preventDefault();
      manual.toggle();
    } else if (key === 't') {
      e.preventDefault();
      if (devicePane.collapsed) devicePane.show();
      // A hidden pane takes no focus until it is drawn again.
      requestAnimationFrame(() => typeFieldRef.current?.focus());
    } else if (key === '[' || key === ']') {
      e.preventDefault();
      (key === '[' ? devicePane : assistantPane).toggle();
    }
  });

  const device = (
    <Panel
      key="device"
      id="device"
      panelRef={devicePane.panelRef}
      defaultSize="300px"
      minSize="240px"
      maxSize="460px"
      collapsible
      collapsedSize="0px"
      className="min-w-0"
      onResize={devicePane.onResize}
    >
      <div dir={dir} inert={devicePane.collapsed} className="h-full bg-surface/40">
        <DevicePanel manual={manual} typeFieldRef={typeFieldRef} />
      </div>
    </Panel>
  );
  /** On the edge of the phone's area, where the pane begins (or began). */
  const handle = (id: 'device' | 'assistant') => {
    const pane = id === 'device' ? devicePane : assistantPane;
    const onLeft = (id === 'device') !== isRTL;
    return (
      <IconButton
        label={t(`live.panel.${id}.${pane.collapsed ? 'show' : 'hide'}`)}
        icon={onLeft === pane.collapsed ? <ChevronRight /> : <ChevronLeft />}
        shortcut={[id === 'device' ? '[' : ']']}
        placement={onLeft ? 'right' : 'left'}
        onPress={pane.toggle}
        className={['absolute top-1/2 z-10 h-16 w-4 min-w-0 -translate-y-1/2 rounded-md bg-default/60 p-0 text-muted hover:text-foreground', id === 'device' ? 'start-0.5' : 'end-0.5'].join(' ')}
      />
    );
  };
  const viewer = (
    <Panel key="viewer" id="viewer" minSize="300px" className="min-w-0">
      <section dir={dir} aria-label={t('live.viewer.title')} className="relative flex h-full min-h-0 flex-col px-5 pt-4 pb-4">
        {handle('device')}
        <PhoneViewer interactive toolbar />
        {handle('assistant')}
      </section>
    </Panel>
  );
  const assistant = (
    <Panel
      key="assistant"
      id="assistant"
      panelRef={assistantPane.panelRef}
      defaultSize="380px"
      minSize="300px"
      maxSize="600px"
      collapsible
      collapsedSize="0px"
      className="min-w-0"
      // Approval toasts stay quiet on this page only while this pane (which lists them) is open.
      onResize={(size) => {
        assistantPane.onResize(size);
        const collapsed = size.inPixels < 1;
        if (appStore.getState().ui.liveAssistantCollapsed !== collapsed) setUi({ liveAssistantCollapsed: collapsed });
      }}
    >
      <div dir={dir} inert={assistantPane.collapsed} className="h-full bg-surface/40">
        <AssistantPanel />
      </div>
    </Panel>
  );
  const sep = (key: string) => <Separator key={key} className="app-separator" />;

  // react-resizable-panels has no RTL mode: keep the group LTR and mirror the order instead.
  const children = isRTL
    ? [assistant, sep('s1'), viewer, sep('s2'), device]
    : [device, sep('s1'), viewer, sep('s2'), assistant];

  return (
    <div className="h-full">
      <Group
        orientation="horizontal"
        dir="ltr"
        defaultLayout={defaultLayout}
        onLayoutChanged={onLayoutChanged}
        className="h-full"
      >
        {children}
      </Group>
      {manual.dialog}
    </div>
  );
}
