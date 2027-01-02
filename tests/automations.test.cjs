const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const flows = require('../flows_smarthome.json');
const nodes = Object.fromEntries(flows.map(node => [node.id, node]));
const minute = 60_000;

function harness(start = '2026-01-05T12:00:00') {
    let now = new Date(start).getTime();
    const timers = [];
    const sent = [];
    const errors = [];
    const store = initial => {
        const values = new Map(Object.entries(initial));
        return {get: key => values.get(key), set: (key, value) => values.set(key, value)};
    };
    const flow = store({});
    const global = store({Mode: 'home', isStandBy: true});
    const context = store({});
    class Clock extends Date {
        constructor(...args) { super(...(args.length ? args : [now])); }
        static now() { return now; }
    }
    const sandbox = vm.createContext({
        Date: Clock, flow, global, context, node: {
            status() {}, error: text => errors.push(text), warn: text => errors.push(text),
            send: msg => sent.push(msg)
        },
        setTimeout: (callback, delay) => timers.push({callback, at: now + delay})
    });
    const run = (id, msg = {}) => {
        sandbox.msg = msg;
        return vm.runInContext(`(function (msg) {${nodes[id].func}\n})(msg)`, sandbox);
    };
    return {
        flow, global, run, errors, sent,
        advance(ms) {
            now += ms;
            for (const timer of timers.filter(timer => timer.at <= now && !timer.fired)) {
                timer.fired = true;
                timer.callback();
            }
        },
        climate(up, down) {
            run('37467325c46967b5', {result: {
                measurements: {temperature: up}, motionSensors: [{measurements: {temperature: down}}]
            }});
            const out = run('dcbeaa616869b3e4', run('ccb62e4a23a30d15'));
            if (Array.isArray(out[0]) && out[0][0].reset) out[0] = out[0][1];
            return out;
        },
        forecast(series, cloud = 90) {
            run('64dd0fd84e556ab7', {payload: {properties: {timeseries: series.map((temperature, i) => ({
                time: new Date(now + i * 60 * minute).toISOString(),
                data: {instant: {details: {air_temperature: temperature, cloud_area_fraction: cloud}}}
            }))}}});
        },
        wake(signal, payload = true) { return run('f7d564cdf8628c53', {wakeSignal: signal, payload}); }
    };
}

test('winter heat and Mill prioritize downstairs; colder hours ahead heat harder', () => {
    const h = harness();
    h.forecast([4, 3, 1]);
    const [command, state] = h.climate(19, 22.2);
    assert.equal(command.mode, 'heat');
    assert.equal(command.swing, 'fixedBottom');
    assert.equal(command.targetTemperature, 25);
    assert.equal(command.fanlevel, 'medium');
    assert.equal(h.run('778c5b0bcdb03f91', state).payload.data.temperature, 23);
    assert.equal(h.climate(19, 23.1)[0].swing, 'fixedTop');
    const mild = harness();
    mild.forecast([12, 12, 13]);
    const [mildCommand] = mild.climate(21.5, 22.6);
    assert.equal(mildCommand.targetTemperature, 24);
    assert.equal(mildCommand.fanlevel, 'low');
});

test('TV off sends the post-TV cooling at once and the Mill never heats against it', () => {
    const h = harness('2026-12-31T21:00:00');
    h.flow.set('millIdleTemp', 22);
    h.global.set('isStandBy', false);
    h.climate(20.5, 22);
    h.advance(minute);
    h.global.set('isStandBy', true);
    const [command, state] = h.run('dcbeaa616869b3e4', h.run('ccb62e4a23a30d15'));
    assert.equal(command[0].reset, true);
    assert.equal(command[1].fanlevel, 'high');
    assert.equal(h.run('778c5b0bcdb03f91', state).payload.data.temperature, 18);
});

test('away keeps the daytime temperature, then the Mill goes down for bedtime', () => {
    const h = harness('2026-01-05T15:00:00');
    h.global.set('Mode', 'away');
    assert.equal(h.run('778c5b0bcdb03f91', h.climate(21, 22.2)[1]).payload.data.temperature, 23);
    assert.equal(h.climate(21.5, 23.1)[1].hp.action, 'off', 'upstairs gets the same 21 °C minimum as at home');
    h.advance(6 * 60 * minute);
    assert.equal(h.run('778c5b0bcdb03f91', h.climate(21, 22.2)[1]).payload.data.temperature, 19);
});

test('Mill keeps holding 23 °C downstairs while the heat pump tops up upstairs', () => {
    const h = harness('2026-01-05T17:00:00');
    h.forecast([1.6, 1, 0]);
    const [command, state] = h.climate(19.7, 23.3);
    assert.equal(command.swing, 'fixedTop');
    assert.equal(h.run('778c5b0bcdb03f91', state).payload.data.temperature, 23);
    h.global.set('isStandBy', false);
    h.forecast([20, 20, 20], 10);
    h.flow.set('isSummer', true);
    const [, cooling] = h.climate(25, 24);
    assert.equal(cooling.hp.action, 'cool');
    assert.equal(h.run('778c5b0bcdb03f91', cooling).payload.data.temperature, 16);
});

test('sun ahead lets winter heating coast, but never below 22 downstairs', () => {
    const h = harness('2026-01-05T10:00:00');
    h.forecast([2, 3, 4, 5, 5, 4, 3], 10);
    assert.equal(h.climate(21.5, 22.5)[1].hp.action, 'off');
    assert.equal(h.climate(21.5, 21.9)[1].hp.action, 'heat');
});

test('sunny summer outlook pre-cools upstairs at 23 even at mild outdoor temperatures; TV caps fan', () => {
    const cloudy = harness('2026-07-06T11:00:00');
    cloudy.forecast([17, 18, 18, 19, 19, 18, 17]);
    assert.equal(cloudy.climate(23.1, 22)[1].hp.action, 'off');
    const sunny = harness('2026-07-06T11:00:00');
    sunny.forecast([17, 18, 18, 19, 19, 18, 17], 10);
    assert.equal(sunny.climate(23.1, 22)[0].swing, 'fixedTop');
    assert.equal(sunny.climate(24, 25)[0].fanlevel, 'high');
    sunny.global.set('isStandBy', false);
    const [command, state] = sunny.climate(24, 25);
    assert.equal(command.swing, 'fixedTop');
    assert.equal(command.fanlevel, 'medium');
    assert.equal(sunny.run('778c5b0bcdb03f91', state).payload.data.temperature, 16);
});

test('bathroom-linked basement motion cannot directly switch lights on during Sleep', () => {
    const h = harness('2026-01-05T08:30:00');
    h.global.set('Mode', 'sleep');
    const gateId = nodes['53b8c66e905a41c3'].wires[1][0];
    assert.equal(h.run(gateId, {payload: true}), null);
    assert.equal(h.run(gateId, {payload: false}).payload, false);
    h.global.set('Mode', 'home');
    assert.equal(h.run(gateId, {payload: true}).payload, true);
});

test('bedtime cooling can wait; post-TV boost extends past 22:00 and expires', () => {
    const h = harness('2026-01-05T20:30:00');
    h.global.set('isStandBy', false);
    assert.equal(h.climate(21, 20)[1].hp.action, 'off');
    h.advance(55 * minute);
    assert.equal(h.climate(21, 21)[1].hp.fan, 'medium');
    h.advance(30 * minute);
    h.global.set('isStandBy', true);
    assert.equal(h.climate(21, 21)[1].hp.fan, 'high');
    h.advance(5 * minute);
    assert.equal(h.climate(21, 21)[1].hp.fan, 'high');
    h.advance(25 * minute);
    assert.equal(h.climate(21, 21)[1].hp.fan, 'low');
    assert.equal(h.climate(21, 19.1)[1].hp.action, 'off');
});

test('invalid readings do not replace measurements or let stale commands through', () => {
    const h = harness();
    h.climate(20, 21);
    h.advance(10 * minute);
    const [, state] = h.climate(undefined, 20);
    assert.equal(h.flow.get('downstairsTemp'), 21);
    assert.equal(state.hp.action, 'paused');
    assert.equal(h.flow.get('lastSensiboHash'), '');
    assert.equal(h.errors.length, 2);
    assert.equal(h.climate(20, 21)[1].hp.action, 'heat');
});

test('a stuck downstairs swing gets a top/bottom pair, not another identical command', () => {
    const h = harness();
    h.climate(23, 21);
    h.global.set('isStandBy', false);
    h.advance(61 * minute);
    assert.equal(h.climate(23, 21)[0], null);
    h.global.set('isStandBy', true);
    const [pair] = h.climate(23, 21);
    assert.equal(pair.length, 2);
    assert.equal(pair[0].swing, 'fixedTop');
    assert.equal(pair[1].swing, 'fixedBottom');
    assert.equal(pair[0].cmdHash, h.flow.get('lastSensiboHash'));
    assert.equal(pair[1].cmdHash, pair[0].cmdHash);
    assert.equal(h.climate(23, 21)[0], null);
    h.climate(23, 23);
    assert.notEqual(h.flow.get('lastSensiboHash'), pair[1].cmdHash);
});

test('one short bathroom trip stays dark; only a distinct second trip wakes the house', () => {
    const h = harness('2026-01-05T07:15:00');
    h.global.set('Mode', 'sleep');
    assert.equal(h.wake('bathroom'), null);
    h.advance(2 * minute);
    h.wake('bathroom', false);
    h.advance(15_000);
    assert.equal(h.wake('bathroom'), null);
    h.wake('bathroom', false);
    h.advance(60_000);
    assert.equal(h.wake('bathroom').payload, true);
    h.advance(15 * minute);
    assert.equal(h.sent.length, 0);
});

test('continuous bathroom presence wakes at 15 minutes; closet and living signals can confirm earlier', () => {
    const sleeping = () => {
        const h = harness('2026-01-03T08:15:00');
        h.global.set('Mode', 'sleep');
        return h;
    };
    const long = sleeping();
    long.wake('bathroom');
    long.advance(15 * minute - 1);
    assert.equal(long.sent.length, 0);
    long.advance(1);
    assert.equal(long.sent[0].payload, true);
    const closet = sleeping();
    assert.equal(closet.wake('closet'), null);
    closet.wake('bathroom');
    assert.equal(closet.wake('closet').payload, true);
    const living = sleeping();
    assert.equal(living.wake('living').payload, true);
});

test('sleeping in after wake-up time warms upstairs to 21 °C but keeps the bedroom cool', () => {
    const early = harness('2026-01-03T06:00:00');
    early.global.set('Mode', 'sleep');
    assert.equal(early.climate(20, 19.5)[1].hp.action, 'off');
    const h = harness('2026-01-03T08:00:00');
    h.global.set('Mode', 'sleep');
    const [command] = h.climate(20, 19.5);
    assert.equal(command.mode, 'heat');
    assert.equal(command.swing, 'fixedTop');
    assert.equal(command.fanlevel, 'low');
    assert.equal(h.climate(21.2, 20.5)[1].hp.action, 'off');
});

test('Sleep is never left stuck: activity from 11:00 to 20:00 ends it', () => {
    const late = harness('2026-01-03T11:05:00');
    late.global.set('Mode', 'sleep');
    assert.equal(late.wake('bathroom').payload, true);
    const evening = harness('2026-01-03T20:00:00');
    evening.global.set('Mode', 'sleep');
    assert.equal(evening.wake('living'), null);
    const night = harness('2026-01-03T03:00:00');
    night.global.set('Mode', 'sleep');
    assert.equal(night.wake('living'), null);
});