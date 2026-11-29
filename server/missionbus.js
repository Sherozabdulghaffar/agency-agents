import { EventEmitter } from 'node:events';

const bus = new EventEmitter();
bus.setMaxListeners(400);

export function emitMission(mission, type, payload = {}) {
  if (!mission) return;
  bus.emit(`mission:${mission.id}`, { type, payload, at: new Date().toISOString() });
}

export function subscribeMission(id, listener) {
  const channel = `mission:${id}`;
  bus.on(channel, listener);
  return () => bus.off(channel, listener);
}
