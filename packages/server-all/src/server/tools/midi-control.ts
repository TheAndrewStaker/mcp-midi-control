/**
 * MIDI port enumeration + reconnect tools — `list_midi_ports` and
 * `reconnect_midi`. Both are device-agnostic and operate on the shared
 * connection registry.
 */

import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

import { listMidiPorts } from '@mcp-midi-control/core/midi/transport.js';
import { listSerialCandidates } from '@mcp-midi-control/core/midi/serialTransport.js';
import { AM4_PORT_NEEDLES } from '@mcp-midi-control/am4/midi.js';

import {
    AM4_LABEL,
    MAX_STAND_DOWN_MS,
    STALE_HANDLE_TIMEOUT_THRESHOLD,
    clearConnectionErrors,
    ensureConnection,
    handOffConnection,
    heldConnectionLabels,
    holdsPortWhileIdle,
    isConnectionOpen,
    portIdleReleaseMs,
    resumeConnection,
    standDownUntil,
} from '@mcp-midi-control/core/server-shared/connections.js';
import {
    describeAgo,
    describeHolder,
    describeInstanceLocks,
} from '@mcp-midi-control/core/server-shared/instanceLock.js';
import {
    EndpointBusyError,
    runExclusiveOnEndpoint,
} from '@mcp-midi-control/core/server-shared/endpointArbiter.js';
import {
    listRegisteredDevices,
    resolveDevice,
} from '@mcp-midi-control/core/protocol-generic/registry.js';
import type { DeviceDescriptor } from '@mcp-midi-control/core/protocol-generic/types.js';
import { invalidateChannelCache } from '@mcp-midi-control/am4/shared/channels.js';

const AM4_DRIVER_HINT = 'The AM4 / Fractal units need Fractal\'s USB driver (https://www.fractalaudio.com/am4-downloads/).';

type PortRow = { name: string; matched: boolean };

/**
 * The first registered descriptor whose `port_match` claims this port name, in
 * registration order (the same tiebreak the dispatcher uses). Port matchers
 * only: an id or display name is not a port name.
 */
export function matchRegisteredDevice(portName: string): DeviceDescriptor | undefined {
    const lower = portName.toLowerCase();
    return listRegisteredDevices().find((desc) => desc.port_match.some((m) =>
        m.pattern instanceof RegExp ? m.pattern.test(portName) : lower.includes(m.pattern.toLowerCase())));
}

/**
 * Device-neutral verdict: which registered devices a visible port matched (and
 * in which directions), and which visible ports matched none. The AM4 driver
 * hint appears only when nothing at all is visible on Windows, where a missing
 * vendor driver is the usual cause.
 */
function registeredDeviceVerdict(inputs: readonly PortRow[], outputs: readonly PortRow[]): string {
    if (inputs.length === 0 && outputs.length === 0) {
        return 'No MIDI ports of any kind are visible. This usually means no MIDI driver is installed, or the device is off or unplugged.'
            + (process.platform === 'win32' ? ` ${AM4_DRIVER_HINT}` : '');
    }
    const seen = new Map<string, { device: DeviceDescriptor; input: boolean; output: boolean }>();
    const unmatched = new Set<string>();
    for (const [rows, dir] of [[inputs, 'input'], [outputs, 'output']] as const) {
        for (const p of rows) {
            const device = matchRegisteredDevice(p.name);
            if (device === undefined) { unmatched.add(p.name); continue; }
            const entry = seen.get(device.id) ?? { device, input: false, output: false };
            entry[dir] = true;
            seen.set(device.id, entry);
        }
    }
    const lines: string[] = [];
    if (seen.size > 0) {
        const parts = [...seen.values()].map((e) => `${e.device.display_name} (${
            e.input && e.output ? 'in + out' : e.input ? 'input only' : 'output only'})`);
        lines.push(`Registered devices visible: ${parts.join(', ')}. The server connects on the next tool call.`);
        if ([...seen.values()].some((e) => !(e.input && e.output))) {
            lines.push('A one-direction device can be sent to but cannot answer reads; if it should answer, check the cable and driver.');
        }
    } else {
        lines.push('No registered device matches a visible port. Check the device is on, its USB cable, and its driver.');
    }
    if (unmatched.size > 0) {
        lines.push(`Visible ports matching no registered device: ${[...unmatched].join(', ')} (reachable with the send_* primitives).`);
    }
    return lines.join('\n');
}

/** Verdict for an explicit `pattern`. Keeps the AM4 driver hint for an AM4 search that found nothing. */
function patternVerdict(needles: readonly string[], inputs: readonly PortRow[], outputs: readonly PortRow[]): string {
    const label = `"${needles.join('" / "')}"`;
    const matchedInput = inputs.some((p) => p.matched);
    const matchedOutput = outputs.some((p) => p.matched);
    const forAm4 = needles.some((n) => AM4_PORT_NEEDLES.some((a) => n.toLowerCase().includes(a)));
    if (matchedInput && matchedOutput) return `Device matching ${label} visible on both input and output.`;
    if (matchedInput || matchedOutput) return `Device matching ${label} partially visible (one direction missing). Check USB cable and driver.`;
    const base = inputs.length === 0 && outputs.length === 0
        ? `No MIDI ports of any kind are visible, so nothing to match ${label} against. This usually means no MIDI driver is installed.`
        : `No MIDI ports match ${label}. Check USB cable, power, and driver.`;
    return forAm4 ? `${base} ${AM4_DRIVER_HINT}` : base;
}

type ToolText = { content: Array<{ type: 'text'; text: string }> };

/**
 * reconnect_midi release:true. Frees the port and lease of one device (`port`)
 * or of every device this session holds, so another session or a script can
 * open it. With `standDownMin`, this session also stays off for that long; with
 * no `port`, the stand-down covers every registered device, because a device
 * already idle-released would otherwise be reopened by this session's next call.
 * Never asks another instance to do anything (the rejected 2026-09-03 handoff).
 */
async function releaseDevices(port: string | undefined, standDownMin: number | undefined): Promise<ToolText> {
    const devices = listRegisteredDevices();
    const labelOf = (d: DeviceDescriptor): string => d.connection_label ?? d.id;
    const nameOf = (label: string): string => devices.find((d) => labelOf(d) === label)?.display_name ?? label;
    let targets: string[];
    if (port !== undefined) {
        const desc = resolveDevice(port);
        if (desc === undefined) {
            return { content: [{ type: 'text', text: `No registered device matches "${port}". Nothing was released.` }] };
        }
        targets = [labelOf(desc)];
    } else {
        targets = standDownMin !== undefined
            ? [...new Set([...devices.map(labelOf), ...heldConnectionLabels()])]
            : heldConnectionLabels();
    }
    if (targets.length === 0) {
        return { content: [{ type: 'text', text: 'This session holds no device, so there is nothing to release.' }] };
    }
    const ms = standDownMin !== undefined ? standDownMin * 60_000 : 0;
    const released: string[] = [];
    const blind: string[] = [];
    const busy: string[] = [];
    let until: number | undefined;
    for (const label of targets) {
        try {
            // Takes the endpoint lock: never close a port under an in-flight op.
            await runExclusiveOnEndpoint(label, 'reconnect_midi release', async () => {
                const r = handOffConnection(label, ms);
                if (r.closed || port !== undefined) released.push(nameOf(label));
                if (r.heldWhileIdle && r.closed) blind.push(nameOf(label));
                if (r.until !== undefined) until = r.until;
                if (label === AM4_LABEL) invalidateChannelCache();
            });
        } catch (err) {
            busy.push(err instanceof EndpointBusyError
                ? `${nameOf(label)} (busy: ${err.holder?.opName ?? 'an in-flight operation'}; retry when it finishes)`
                : `${nameOf(label)} (${err instanceof Error ? err.message : String(err)})`);
        }
    }
    const lines: string[] = [];
    if (released.length > 0) {
        lines.push(`Released ${released.join(', ')}: port closed and lease freed; another session or script can open it now.`);
    } else if (busy.length === 0) {
        lines.push('No device was open in this session; nothing to close.');
    }
    if (blind.length > 0) {
        lines.push(
            `${blind.join(', ')}: this session can no longer see front-panel edits, so its buffer now counts as edited: ` +
            'a preset switch here needs on_active_preset_edited ("discard" or "save_active_first").',
        );
    }
    if (until !== undefined) {
        const at = new Date(until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        lines.push(
            `Standing down until ${at}: this session refuses to reopen ${port !== undefined ? nameOf(targets[0]) : 'any device'} until then. ` +
            'Call reconnect_midi without release to resume sooner.',
        );
    } else if (released.length > 0) {
        lines.push('This session reopens it on its next call to that device.');
    }
    if (busy.length > 0) lines.push(`Not released: ${busy.join('; ')}.`);
    return { content: [{ type: 'text', text: lines.join('\n') }] };
}

export function registerMidiControlTools(server: McpServer): void {
    server.registerTool('list_midi_ports', {
        title: 'List MIDI Ports',
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
        description: [
            'List every MIDI input + output port the OS exposes. Safe any time; opens no connection. Also lists every device LEASE: which mcp-midi-control instance (this one or another session) holds which device.',
            'Call when the user reports a device isn\'t connected, to diagnose whether the device is visible, the driver is installed, or another app holds the port.',
            '- Tags each port with the registered device it matches and names visible ports no device matches. `pattern` tags by name substring instead.',
            '- If a port shows up here, just call the tool you want and the server binds to it on the next call. No need to call reconnect_midi first; it only recovers a handle that died after a USB replug.',
        ].join(' '),
        inputSchema: {
            pattern: z.union([z.string(), z.array(z.string())]).optional().describe(
                'Name substring(s) to tag, case-insensitive. Omit to tag by the registered devices\' own port matchers.',
            ),
        },
    }, async ({ pattern }) => {
        const needles = pattern === undefined
            ? undefined
            : Array.isArray(pattern) ? pattern : [pattern];
        const { inputs, outputs } = listMidiPorts(needles ?? []);
        const verdict = needles !== undefined
            ? patternVerdict(needles, inputs, outputs)
            : registeredDeviceVerdict(inputs, outputs);
        const format = (port: { index: number; name: string; matched: boolean }): string => {
            const tag = needles !== undefined
                ? (port.matched ? `matches "${needles.join('" / "')}"` : undefined)
                : matchRegisteredDevice(port.name)?.display_name;
            return `  [${port.index}] ${port.name}${tag !== undefined ? `  ← ${tag}` : ''}`;
        };
        // Serial (USB-CDC) candidates — the FM3 is a serial device over USB,
        // not a MIDI device, so it never appears in the MIDI lists above.
        // Surface Fractal-looking serial ports here so "is my FM3 visible?"
        // is answerable from this one tool. Time-boxed: SerialPort.list()
        // can stall for seconds on Windows boxes with Bluetooth COM ports,
        // and this tool promises to be safe/fast any time.
        let serialSection = '';
        try {
            const serial = await Promise.race([
                listSerialCandidates(),
                new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 1500)),
            ]);
            if (serial !== undefined) {
                const fractalSerial = serial.filter((c) => c.matchReason !== undefined);
                if (fractalSerial.length > 0) {
                    serialSection =
                        `\n\nSerial (USB-CDC) ports, the FM3 control channel (the FM3 is not a USB MIDI device):\n` +
                        fractalSerial
                            .map((c) => `  ${c.path}  ← ${c.matchReason}${c.friendlyName ? ` (${c.friendlyName})` : ''}`)
                            .join('\n');
                } else if (serial.length > 0) {
                    // No Fractal metadata matched, but serial ports exist: an FM3
                    // can enumerate metadata-less. Name the escape hatch here so
                    // this one tool fully answers "is my FM3 visible?".
                    serialSection =
                        `\n\nSerial (USB-CDC) ports visible (none look Fractal): ` +
                        serial.map((c) => c.path).join(', ') +
                        `\nIf one of these is an FM3, set MCP_FM3_SERIAL_PATH=<path> in the server's environment.`;
                }
            }
        } catch {
            // Serial enumeration is best-effort; MIDI listing stays authoritative.
        }
        // Device leases: who holds which device, across EVERY mcp-midi-control
        // instance on this machine (this session, another Claude session, the
        // standalone console). Read from the lock directory; opens no port.
        // This is the "both sides can see it is in use" half of the lease.
        let leaseSection = '';
        let leaseNote = '';
        const leases = describeInstanceLocks();
        if (leases.length > 0) {
            const graceS = Math.round(portIdleReleaseMs() / 1000);
            const rows = leases.map((l) => {
                const active = describeAgo(l.lastActiveAt);
                if (l.ours) {
                    return `  ${l.label}: held by THIS instance${active !== undefined ? `, last device operation ${active}` : ''}`;
                }
                if (!l.alive) {
                    return `  ${l.label}: stale lease left by exited pid ${l.pid}; reclaimed automatically on the next use`;
                }
                const until = holdsPortWhileIdle(l.label)
                    ? 'until that instance exits (this device keeps its port for the whole session)'
                    : graceS > 0
                        ? `until it goes idle (ports auto-release ${graceS} s after an instance's last operation)`
                        : 'until that instance exits (idle release is disabled)';
                return `  ${l.label}: held by ANOTHER instance (${describeHolder(l)}); this instance cannot read or write it ${until}`;
            });
            leaseSection = `\n\nDevice leases (which mcp-midi-control instance holds which device):\n${rows.join('\n')}`;
            const foreign = leases.filter((l) => !l.ours && l.alive);
            if (foreign.length > 0) {
                leaseNote = `\nNOTE: ${foreign.length} device lease(s) are held by another mcp-midi-control instance; see "Device leases" below.`;
            }
        }
        // Stand-downs (reconnect_midi release:true + stand_down_min): THIS
        // instance's own refusal to reopen a device. In-process, so only this
        // instance's listing shows it; other instances just see a free lease.
        const stood = listRegisteredDevices()
            .map((dd) => ({ name: dd.display_name, until: standDownUntil(dd.connection_label ?? dd.id) }))
            .filter((x) => x.until !== undefined);
        const standDownSection = stood.length === 0 ? '' :
            '\n\nStood down (this instance will not reopen until the time shown; reconnect_midi without release resumes):\n' +
            stood.map((x) => `  ${x.name}: until ${new Date(x.until as number).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`).join('\n');
        return {
            content: [{
                type: 'text',
                text:
                    `${verdict}${leaseNote}\n\n` +
                    `Inputs (${inputs.length}):\n` +
                    (inputs.length ? inputs.map(format).join('\n') : '  (none)') +
                    `\n\nOutputs (${outputs.length}):\n` +
                    (outputs.length ? outputs.map(format).join('\n') : '  (none)') +
                    serialSection +
                    leaseSection +
                    standDownSection,
            }],
        };
    });

    server.registerTool('reconnect_midi', {
        title: 'Reconnect MIDI',
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        description: `Rarely needed: every tool call opens the device itself, and a handle is reopened after ${STALE_HANDLE_TIMEOUT_THRESHOLD} ack-less writes. Not a warm-up step; after plugging a device in, just call the tool you want. Two uses: (1) recover a handle that died mid-session (USB replug, power-cycle) when the retried call still fails; (2) release:true, when the user wants another session or script to drive a device: frees this session's port and lease now (the Axe-Fx II otherwise keeps its port all session). Without \`port\` it acts on the devices this session holds.`,
        inputSchema: {
            port: z.string().optional().describe(
                'Port-name needle for one device (e.g. "am4", "hydra", "axe-fx"). Omit for every device this session holds.',
            ),
            release: z.boolean().optional().describe(
                'true: close the port and free the lease instead of reopening.',
            ),
            stand_down_min: z.number().int().min(1).max(MAX_STAND_DOWN_MS / 60_000).optional().describe(
                'With release: refuse to reopen for this many minutes. A plain reconnect_midi resumes early.',
            ),
        },
    }, async ({ port, release, stand_down_min }) => {
        if (stand_down_min !== undefined && release !== true) {
            return { content: [{ type: 'text', text: 'stand_down_min needs release:true. Nothing was changed.' }] };
        }
        if (release === true) return releaseDevices(port, stand_down_min);
        // When called with no port, scan visible MIDI ports and reconnect
        // every registered device that's present. Pre-fix the tool
        // defaulted to AM4 — agents on a non-AM4 setup (e.g. only the
        // Hydrasynth connected during a session swap) got an AM4-specific
        // error and the tool was unusable. Bug E in the alpha.13 report.
        //
        // 2026-05-23 history (still applies to the named-port path):
        // resolve the port to a registered descriptor FIRST so we clear
        // the cache under the canonical connection_label, not the agent's
        // literal port string. Pre-fix: agent passed `port:"hydra"`,
        // reconnect_midi cleared cache under "hydra" (no-op), while the
        // real stale entries were under "hydrasynth" — the stale error
        // survived the reconnect and every subsequent get_params re-threw
        // it. Now we resolve via the registry's port_match patterns and
        // clear under the descriptor's connection_label.
        if (port === undefined) {
            const devices = listRegisteredDevices();
            const { outputs } = listMidiPorts();
            type Attempted = { display: string; label: string; error?: string };
            const attempted: Attempted[] = [];
            const skipped: string[] = [];
            const notOpen: string[] = [];
            const resumed: string[] = [];
            clearConnectionErrors();
            for (const desc of devices) {
                const visible = desc.port_match.some((m) => {
                    if (m.pattern instanceof RegExp) {
                        const re = m.pattern;
                        return outputs.some((p) => re.test(p.name));
                    }
                    const needle = m.pattern.toLowerCase();
                    return outputs.some((p) => p.name.toLowerCase().includes(needle));
                });
                if (!visible) {
                    skipped.push(desc.display_name);
                    continue;
                }
                const label = desc.connection_label ?? desc.id;
                if (resumeConnection(label)) resumed.push(desc.display_name);
                // Only what THIS session holds: reopening every visible device
                // took the lease of devices another session was using.
                if (!isConnectionOpen(label)) {
                    notOpen.push(desc.display_name);
                    continue;
                }
                try {
                    // Connection-arbiter Phase B: a forced reconnect closes the
                    // port, so it takes the endpoint lock like any other op — it
                    // must never close a handle out from under an in-flight
                    // holder (e.g. an agent that saw device_busy "helpfully"
                    // reconnecting into a live stream).
                    await runExclusiveOnEndpoint(label, 'reconnect_midi', async () => {
                        ensureConnection(label, true);
                        if (label === AM4_LABEL) invalidateChannelCache();
                    });
                    attempted.push({ display: desc.display_name, label });
                } catch (err) {
                    const msg = err instanceof EndpointBusyError
                        ? `busy mid-operation (${err.holder?.opName ?? 'an in-flight operation'} is using it); ` +
                          'NOT reconnected — forcing a reconnect would close the port under it. Retry when it finishes.'
                        : err instanceof Error ? err.message : String(err);
                    attempted.push({ display: desc.display_name, label, error: msg });
                }
            }
            const okList = attempted.filter((a) => a.error === undefined);
            const failList = attempted.filter((a) => a.error !== undefined);
            const lines: string[] = [];
            if (okList.length > 0) {
                lines.push(
                    `Reconnected ${okList.length} visible device(s): ${okList.map((a) => a.display).join(', ')}. ` +
                    'Next tool call for each will use a fresh port handle.',
                );
            }
            if (failList.length > 0) {
                lines.push('Reconnect attempts that errored:');
                for (const a of failList) lines.push(`  ${a.display}: ${a.error}`);
            }
            if (resumed.length > 0) lines.push(`Stand-down ended for: ${resumed.join(', ')}.`);
            if (okList.length === 0 && failList.length === 0 && notOpen.length > 0) {
                lines.push(
                    `Nothing to reconnect: this session has no open handle on ${notOpen.join(', ')}. ` +
                    'The next tool call for each opens it fresh.',
                );
            } else if (okList.length === 0 && failList.length === 0) {
                lines.push(
                    `No registered devices are currently visible on the MIDI bus. ` +
                    `Registered: ${skipped.join(', ') || '(none)'}. ` +
                    `Visible MIDI outputs: ${outputs.length === 0 ? '(none)' : outputs.map((p) => p.name).join(', ')}. ` +
                    'Check USB cable, device power, and driver install.',
                );
            } else if (skipped.length > 0) {
                lines.push(`Skipped (not visible on bus): ${skipped.join(', ')}.`);
            }
            return { content: [{ type: 'text', text: lines.join('\n') }] };
        }
        const descriptor = resolveDevice(port);
        const label = descriptor?.connection_label ?? descriptor?.id ?? port;
        const isAM4 = label === AM4_LABEL;
        try {
            // Connection-arbiter Phase B: reconnect takes the endpoint lock so
            // it can never close the port under an in-flight operation.
            resumeConnection(label);
            await runExclusiveOnEndpoint(label, 'reconnect_midi', async () => {
                ensureConnection(label, true);
                if (isAM4) {
                    // Fresh AM4 connection = we don't know anything about the hardware
                    // state, so the channel cache is no longer trustworthy. Channels
                    // are AM4-specific; non-AM4 reconnects don't touch this cache.
                    invalidateChannelCache();
                }
            });
            const deviceName = descriptor?.display_name ?? `port matching "${port}"`;
            return {
                content: [{
                    type: 'text',
                    text: isAM4
                        ? `MIDI connection reset (${deviceName}). Next tool call will use a fresh port handle. ` +
                            'Channel cache cleared. If writes still don\'t ack after this, the issue ' +
                            'is below the server (device powered off, USB unplugged, or driver wedged).'
                        : `MIDI connection reset (${deviceName}). Next call to that ` +
                            'device will use a fresh handle. If writes still don\'t ack, check the ' +
                            'device is powered and the cable is seated.',
                }],
            };
        } catch (err) {
            const deviceName = descriptor?.display_name ?? `port matching "${port}"`;
            if (err instanceof EndpointBusyError) {
                // Refusal, not failure: the port is healthy and IN USE. Closing
                // it now would cut the in-flight operation off mid-write.
                return {
                    content: [{
                        type: 'text',
                        text: `NOT reconnected: ${deviceName} is busy mid-operation ` +
                            `(${err.holder?.opName ?? 'an in-flight operation'} is using its connection). ` +
                            'A forced reconnect would close the port under it. Wait for that operation to finish, then retry if the handle still looks dead.',
                    }],
                };
            }
            const msg = err instanceof Error ? err.message : String(err);
            return {
                content: [{
                    type: 'text',
                    text: `Reconnect failed for ${deviceName}: ${msg}\n\n` +
                        'Most common causes:\n' +
                        '  - device is off or not connected by USB\n' +
                        '  - device driver not installed' +
                        (isAM4 ? '\n  - AM4 driver: https://www.fractalaudio.com/am4-downloads/' : ''),
                }],
            };
        }
    });
}
