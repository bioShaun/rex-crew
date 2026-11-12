import { appendEvent } from '../../src/core/events.js';

const [eventsPath, workerId, countStr] = process.argv.slice(2);
const count = parseInt(countStr || '200', 10);

for (let i = 0; i < count; i++) {
  appendEvent(eventsPath, {
    type: 'message',
    from: workerId,
    to: [],
    body: `msg ${workerId} ${i}`,
  });
}
