// Left panel of Live Control: connection facts, honest stream numbers,
// permissions, the manual-control switch and manual input buttons.

import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp } from '@gravity-ui/icons';
import { Button, Description, Label, Switch, Tooltip } from '@heroui/react';
import type { ReactNode, RefObject } from 'react';

import { IconButton } from '../../components/IconButton';
import { KbdHint } from '../../components/KbdHint';
import { KeyValueList } from '../../components/KeyValue';
import { Section } from '../../components/Panel';
import { PermissionBanner } from '../../components/PermissionBanner';
import { scrollScreen } from '../../components/phone/phone-actions';
import { StatusChip } from '../../components/StatusChip';
import { liveErrorText, mcpChip, mirroringChip, missingPermissions } from '../../lib/device-state';
import { useI18n } from '../../lib/i18n';
import { useLiveScreen } from '../../lib/live-screen';
import { useAppStore } from '../../state/store';
import { NAV_BUTTONS, OpenAppForm, SCROLL_BUTTONS, TypeTextForm, usePhoneControls } from './phone-controls';
import type { useManualControl } from './useManualControl';

type ManualControl = ReturnType<typeof useManualControl>;

export interface DevicePanelProps {
  manual: ManualControl;
  typeFieldRef: RefObject<HTMLInputElement | null>;
}

function ActionButton({
  label,
  hint,
  icon,
  disabledReason,
  onPress,
  pending,
}: {
  label: string;
  hint: string;
  icon: ReactNode;
  disabledReason: string | null;
  onPress: () => void;
  pending: boolean;
}) {
  const disabled = Boolean(disabledReason);
  const button = (
    <Button
      variant="secondary"
      size="sm"
      fullWidth
      isDisabled={disabled}
      isPending={pending}
      onPress={onPress}
      className="h-9 justify-start gap-2 rounded-xl [&_svg]:size-4"
    >
      {icon}
      <span className="truncate">{label}</span>
    </Button>
  );
  return (
    <Tooltip delay={500} closeDelay={0}>
      {disabled ? <Tooltip.Trigger className="block w-full rounded-xl">{button}</Tooltip.Trigger> : button}
      <Tooltip.Content className="max-w-64 text-xs leading-relaxed">{disabled ? disabledReason : hint}</Tooltip.Content>
    </Tooltip>
  );
}

const KEYS: { key: string; labelKey: string; display: ReactNode }[] = [
  { key: 'return', labelKey: 'live.keys.return', display: <KbdHint keys={['enter']} /> },
  { key: 'delete', labelKey: 'live.keys.delete', display: <KbdHint keys={['delete']} /> },
  { key: 'escape', labelKey: 'live.keys.escape', display: <KbdHint keys={['escape']} /> },
  { key: 'tab', labelKey: 'live.keys.tab', display: <KbdHint keys={['tab']} /> },
  { key: 'space', labelKey: 'live.keys.space', display: <KbdHint keys={['space']} /> },
  { key: 'left', labelKey: 'live.keys.left', display: <ArrowLeft /> },
  { key: 'up', labelKey: 'live.keys.up', display: <ArrowUp /> },
  { key: 'down', labelKey: 'live.keys.down', display: <ArrowDown /> },
  { key: 'right', labelKey: 'live.keys.right', display: <ArrowRight /> },
];

const ARROWS = new Set(['left', 'up', 'down', 'right']);

export function DevicePanel({ manual, typeFieldRef }: DevicePanelProps) {
  const { t, formatNumber } = useI18n();
  const status = useAppStore((s) => s.status);
  const settings = useAppStore((s) => s.settings);
  const stream = useAppStore((s) => s.stream);
  const frame = useAppStore((s) => s.frame);
  const live = useLiveScreen();
  const controls = usePhoneControls();
  const { usb, reason, pending, send } = controls;

  const geometry = status?.mirroring.geometry ?? null;
  const mcp = mcpChip(status?.server.state);
  const mir = mirroringChip(status?.mirroring.state);
  const fps = (v: number) => t('live.device.fps', { value: formatNumber(v, { maximumFractionDigits: 1, minimumFractionDigits: 1 }) });
  const missing = missingPermissions(status);
  // The scale of the picture on screen: live frames may be downscaled from the 2× backing scale.
  const shown = live.flowing && live.view ? live.view.meta : frame;
  const liveCaptureOn = settings?.connection.screenshot.liveCapture ?? true;
  const liveValue = live.flowing
    ? t('live.device.liveValue', {
        fps: formatNumber(live.fps, { maximumFractionDigits: live.fps < 10 ? 1 : 0 }),
        latency: formatNumber(Math.round(live.latencyMs ?? 0)),
      })
    : !liveCaptureOn
      ? t('live.device.liveOff')
      : stream?.liveAvailable === false
        ? t('live.device.liveUnavailable')
        : t('live.device.liveInactive');

  return (
    <div className="app-scroll flex h-full flex-col gap-6 p-4" aria-label={t('live.panel.device')}>
      <Section title={t('live.device.connection')}>
        <KeyValueList
          dense
          items={[
            { label: t('live.device.target'), value: status?.mirroring.target || '—', mono: true },
            { label: t('live.device.mirroring'), value: <StatusChip tone={mir.tone} size="sm" label={t(mir.labelKey)} tooltip={status?.mirroring.rawStatus || undefined} /> },
            { label: t('live.device.mcp'), value: <StatusChip tone={mcp.tone} size="sm" label={t(mcp.labelKey)} tooltip={t(mcp.hintKey)} /> },
          ]}
        />
      </Section>

      <Section title={t('live.device.screen')}>
        <KeyValueList
          dense
          items={[
            {
              label: t('live.device.size'),
              value: geometry ? t('live.device.sizeValue', { width: geometry.widthPt, height: geometry.heightPt }) : t('live.device.unknown'),
            },
            { label: t('live.device.orientation'), value: geometry ? t(`orientation.${geometry.orientation}`) : t('live.device.unknown') },
            {
              label: t('live.device.scale'),
              value:
                shown?.pxPerPt != null
                  ? t('live.device.scaleValue', {
                      value: formatNumber(shown.pxPerPt, { maximumFractionDigits: 2 }),
                      width: shown.widthPx,
                      height: shown.heightPx,
                    })
                  : t('live.device.unknown'),
            },
          ]}
        />
      </Section>

      <Section title={t('live.device.updates')} description={live.flowing ? t(usb ? 'live.device.updatesLiveUsbNote' : 'live.device.updatesLiveNote') : t('live.device.updatesNote')}>
        <KeyValueList
          dense
          items={[
            {
              label: t('live.device.mode'),
              value: stream?.mode === 'live-screencapturekit' ? t(usb ? 'live.device.modeLiveUsb' : 'live.device.modeLive') : t('live.device.modePolling'),
            },
            {
              label: t('live.device.liveView'),
              value: live.flowing ? <span className="text-success">{liveValue}</span> : liveValue,
              hint: !live.flowing && liveCaptureOn && stream?.liveError ? liveErrorText(stream.liveError, t) : undefined,
            },
            { label: t('live.device.targetFps'), value: stream ? fps(stream.targetFps) : '—' },
            {
              label: t('live.device.measuredFps'),
              value: stream ? fps(stream.measuredFps) : '—',
              hint: stream && !stream.running && stream.pausedReason ? t('live.device.pollingPaused', { reason: stream.pausedReason }) : undefined,
            },
            { label: t('live.device.latency'), value: stream ? t('live.device.ms', { value: formatNumber(Math.round(stream.avgLatencyMs)) }) : '—' },
          ]}
        />
      </Section>

      <Section title={t('live.device.permissions')}>
        <div className="flex flex-wrap gap-1.5">
          <StatusChip
            size="sm"
            tone={status?.permissions.screenRecording === 'granted' ? 'success' : 'warning'}
            label={`${t('live.device.screenRecording')}: ${t(`permission.state.${status?.permissions.screenRecording ?? 'unknown'}`)}`}
          />
          <StatusChip
            size="sm"
            tone={status?.permissions.accessibility === 'granted' ? 'success' : 'warning'}
            label={`${t('live.device.accessibility')}: ${t(`permission.state.${status?.permissions.accessibility ?? 'unknown'}`)}`}
          />
        </div>
        {missing.length > 0 ? <PermissionBanner panes={missing} compact /> : null}
      </Section>

      <Section title={t('live.manual.title')}>
        <div className="rounded-xl border border-hairline bg-surface-secondary p-3">
          <Switch
            isSelected={manual.enabled}
            onChange={(next) => manual.request(next)}
            isDisabled={manual.cannotTurnOn || manual.pending}
            size="md"
          >
            <Switch.Content className="flex w-full items-center gap-3">
              <Switch.Control>
                <Switch.Thumb />
              </Switch.Control>
              <Label className="flex-1 text-[13px] font-medium text-foreground">{t('live.manual.switch')}</Label>
              <KbdHint keys={['M']} />
            </Switch.Content>
            <Description className="mt-2 block text-xs leading-relaxed text-muted">
              {!manual.canControl
                ? t('input.reason.viewOnly')
                : manual.enabled
                  ? t('live.manual.on')
                  : !manual.isLocal
                    ? t('live.manual.localOnly')
                    : t('live.manual.off')}
            </Description>
          </Switch>
        </div>
        {manual.enabled && reason ? <p className="text-xs leading-relaxed text-warning">{reason}</p> : null}
      </Section>

      <Section title={t('live.nav.title')}>
        <div className="grid grid-cols-2 gap-1.5">
          {NAV_BUTTONS.map((b) => (
            <ActionButton key={b.id} label={t(b.labelKey)} hint={t(b.hintKey)} icon={b.icon} disabledReason={reason} pending={pending === b.id} onPress={() => void send(b.id, b.action)} />
          ))}
        </div>
      </Section>

      {usb ? (
        <Section title={t('live.scroll.title')} description={t('live.scroll.hint')}>
          <div dir="ltr" className="grid grid-cols-4 gap-1.5">
            {SCROLL_BUTTONS.map((b) => (
              <IconButton
                key={b.direction}
                label={t(b.labelKey)}
                icon={b.icon}
                variant="secondary"
                isDisabled={Boolean(reason)}
                disabledReason={reason}
                onPress={() => void scrollScreen(b.direction)}
                className="h-9 w-full rounded-xl"
              />
            ))}
          </div>
        </Section>
      ) : null}

      <Section title={t('live.app.title')} description={t(usb ? 'live.app.hintUsb' : 'live.app.hint')}>
        <OpenAppForm controls={controls} />
      </Section>

      <Section
        title={t('live.type.title')}
        description={t('live.type.hint')}
        actions={
          <Tooltip delay={300}>
            <Tooltip.Trigger className="rounded-md">
              <KbdHint keys={['T']} />
            </Tooltip.Trigger>
            <Tooltip.Content className="text-xs">{t('live.type.focusShortcut')}</Tooltip.Content>
          </Tooltip>
        }
      >
        <TypeTextForm controls={controls} fieldRef={typeFieldRef} />
        <div className="flex flex-wrap gap-1" role="group" aria-label={t('live.keys.title')}>
          {/* Over USB the arrows would only move the cursor in a text field; scrolling has its own buttons. */}
          {KEYS.filter((k) => !usb || !ARROWS.has(k.key)).map((k) => (
            <IconButton
              key={k.key}
              label={t(k.labelKey)}
              icon={<span className="flex items-center text-xs [&>svg]:size-3.5">{k.display}</span>}
              variant="secondary"
              size="sm"
              isDisabled={Boolean(reason)}
              disabledReason={reason}
              isPending={pending === `key-${k.key}`}
              onPress={() => void send(`key-${k.key}`, { kind: 'press_key', key: k.key })}
              className="h-8 min-w-9 rounded-lg px-2"
            />
          ))}
        </div>
      </Section>
    </div>
  );
}
