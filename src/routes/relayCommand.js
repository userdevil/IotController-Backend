import { randomBytes } from 'node:crypto';
import { Router } from 'express';
import { Device } from '../db/models/index.js';
import { reverseHexBytes } from '../utils/hexCodec.js';

const router = Router();
const COMMAND_TTL_MS = 60_000;
const CLAIM_LEASE_MS = 20_000;

async function findDeviceByAnyId(value) {
  const id = String(value || '').trim().toUpperCase();
  if (!/^[0-9A-F]{8}$/.test(id)) return null;
  let device = await Device.findOne({ system_id: id }).lean();
  if (!device) device = await Device.findOne({ system_id: reverseHexBytes(id) }).lean();
  return device;
}

router.post('/relay-command/poll', async (req, res) => {
  try {
    if (req.body?.TYPE !== 'RELAY_COMMAND_POLL') {
      return res.status(400).json({ error: 'Invalid TYPE' });
    }
    const device = await findDeviceByAnyId(req.body.SYSTEM_ID);
    if (!device) return res.status(404).json({ error: 'Device not found' });
    const command = device.relay_command;
    if (!command || !['pending', 'claimed'].includes(command.status)) {
      return res.json({ status: 'idle' });
    }

    const now = Date.now();
    const createdAt = Number(command.created_at || 0);
    if (!createdAt || now - createdAt > COMMAND_TTL_MS) {
      await Device.updateOne(
        { system_id: device.system_id, 'relay_command.command_id': command.command_id },
        { $set: { 'relay_command.status': 'expired', 'relay_command.completed_at': now } }
      );
      return res.json({ status: 'idle' });
    }

    // A stale claim can be retried after a device reset. The command is an
    // idempotent target state (ON/OFF), and the database still holds only one.
    if (command.status === 'claimed' && now - Number(command.claimed_at || 0) < CLAIM_LEASE_MS) {
      return res.json({ status: 'idle' });
    }
    const claimed = await Device.findOneAndUpdate(
      {
        system_id: device.system_id,
        'relay_command.command_id': command.command_id,
        'relay_command.status': command.status,
      },
      { $set: { 'relay_command.status': 'claimed', 'relay_command.claimed_at': now } },
      { new: true }
    ).lean();
    if (!claimed?.relay_command) return res.json({ status: 'idle' });

    const active = claimed.relay_command;
    return res.json({
      status: 'command',
      commandId: active.command_id,
      module: String(active.module).padStart(2, '0'),
      channel: String(active.channel),
      state: active.state,
    });
  } catch (err) {
    console.error('[RELAY_API] Poll failed:', err);
    return res.status(500).json({ error: 'Relay command poll failed' });
  }
});

router.post('/relay-command/result', async (req, res) => {
  try {
    const { TYPE, SYSTEM_ID, commandId, result } = req.body || {};
    if (TYPE !== 'RELAY_COMMAND_RESULT' || !commandId || !['OK', 'ERROR'].includes(result)) {
      return res.status(400).json({ error: 'Invalid relay command result' });
    }
    const device = await findDeviceByAnyId(SYSTEM_ID);
    if (!device) return res.status(404).json({ error: 'Device not found' });
    const now = Date.now();
    const saved = await Device.findOneAndUpdate(
      {
        system_id: device.system_id,
        'relay_command.command_id': String(commandId),
        'relay_command.status': { $in: ['claimed', 'completed'] },
      },
      {
        $set: {
          'relay_command.status': 'completed',
          'relay_command.result': result,
          'relay_command.completed_at': now,
        },
      },
      { new: true }
    ).lean();
    if (!saved) return res.status(409).json({ error: 'Command is no longer active' });
    return res.json({ status: 'completed', commandId: String(commandId), result });
  } catch (err) {
    console.error('[RELAY_API] Result update failed:', err);
    return res.status(500).json({ error: 'Relay command result update failed' });
  }
});

router.post('/manage/devices/:systemId/relay-commands', async (req, res) => {
  try {
    const device = await findDeviceByAnyId(req.params.systemId);
    if (!device) return res.status(404).json({ error: 'Device not found' });
    const module = Number(req.body?.module ?? 1);
    const channel = Number(req.body?.channel);
    const state = String(req.body?.state || '').toUpperCase();
    if (module !== 1 || !Number.isInteger(channel) || channel < 1 || channel > 8 || !['ON', 'OFF'].includes(state)) {
      return res.status(400).json({ error: 'Fixed module 1 supports channels 1–8 and state ON/OFF' });
    }

    const now = Date.now();
    const commandId = `${now.toString(36)}-${randomBytes(6).toString('hex')}`;
    const activeBefore = device.relay_command;
    const isActive = activeBefore && ['pending', 'claimed'].includes(activeBefore.status) &&
      now - Number(activeBefore.created_at || 0) <= COMMAND_TTL_MS;
    if (isActive) {
      return res.status(409).json({
        error: 'A relay command is already active for this device',
        commandId: activeBefore.command_id,
        status: activeBefore.status,
      });
    }

    const saved = await Device.findOneAndUpdate(
      {
        system_id: device.system_id,
        $or: [
          { relay_command: null },
          { relay_command: { $exists: false } },
          { 'relay_command.status': { $nin: ['pending', 'claimed'] } },
          { 'relay_command.created_at': { $lte: now - COMMAND_TTL_MS } },
        ],
      },
      {
        $set: {
          relay_command: {
            command_id: commandId,
            module,
            channel,
            state,
            status: 'pending',
            created_at: now,
          },
        },
      },
      { new: true }
    ).lean();
    if (!saved) {
      return res.status(409).json({ error: 'A relay command is already active for this device' });
    }
    console.log(`[RELAY_API] Command ${commandId} ${state}, device=${device.system_id}, channel=${channel}`);
    return res.status(202).json({ commandId, status: 'pending', module, channel, state });
  } catch (err) {
    console.error('[RELAY_API] Command creation failed:', err);
    return res.status(500).json({ error: 'Could not create relay command' });
  }
});

router.get('/manage/devices/:systemId/relay-commands/:commandId', async (req, res) => {
  try {
    const device = await findDeviceByAnyId(req.params.systemId);
    if (!device) return res.status(404).json({ error: 'Device not found' });
    const command = device.relay_command;
    if (!command || command.command_id !== req.params.commandId) {
      return res.status(404).json({ error: 'Relay command not found' });
    }
    return res.json({
      commandId: command.command_id,
      status: command.status,
      result: command.result || null,
      module: command.module,
      channel: command.channel,
      state: command.state,
    });
  } catch (err) {
    console.error('[RELAY_API] Command status lookup failed:', err);
    return res.status(500).json({ error: 'Could not read relay command status' });
  }
});

export default router;
