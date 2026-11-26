const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const start = html.indexOf('        async function removerItemMesa(');
const end = html.indexOf('        function adicionarItensMesa(', start);
assert.ok(start !== -1 && end !== -1);

function setup(order, options = {}) {
    const messages = [];
    let saves = 0;
    let renders = 0;
    let prints = 0;
    const context = {
        S: { orders: [order] },
        currentUser: { name: 'Garçom' },
        selectedMesa: 3,
        supabaseClient: options.sync ? {} : null,
        syncSharedState: options.sync,
        isOrderOpen: order => !order.paid && order.status !== 'CANCELADO',
        confirm: () => options.confirm !== false,
        toast: message => messages.push(message),
        renderAll: () => { renders++; },
        save: async () => { saves++; return true; },
        qzSettings: { options: { printCancellation: true } },
        printThermal: () => { prints++; },
        printOrderEdit: async () => true
    };
    vm.runInNewContext(`${html.slice(start, end)}\nthis.edit = removerItemMesa;`, context);
    return { context, messages, get saves() { return saves; }, get renders() { return renders; }, get prints() { return prints; } };
}

function order() {
    return {
        id: 12, type: 'MESA', mesa: 3, status: 'PENDENTE', paid: false,
        items: [{ name: 'Pizza', qty: 2, price: 20, det: ['Queijo'] }, { name: 'Suco', qty: 1, price: 10, det: [] }],
        sub: 50, svc: 5, svcPct: 10, taxa: 0, total: 55
    };
}

test('reducing quantity updates the bill and retains a removal record', async () => {
    const original = order();
    const env = setup(original);
    await env.context.edit(12, 0, false);
    assert.equal(original.items[0].qty, 1);
    assert.equal(original.sub, 30);
    assert.equal(original.svc, 3);
    assert.equal(original.total, 33);
    assert.equal(original.removedItems[0].item.qty, 1);
    assert.equal(original.removedItems[0].by, 'Garçom');
    assert.equal(env.saves, 1);
    assert.equal(env.renders, 1);
});

test('removing an entire item preserves other items and a disabled service fee', async () => {
    const original = order();
    original.svc = 0;
    original.total = 50;
    const env = setup(original);
    await env.context.edit(12, 0, true);
    assert.equal(original.items.length, 1);
    assert.equal(original.items[0].name, 'Suco');
    assert.equal(original.removedItems[0].item.qty, 2);
    assert.equal(original.total, 10);
    assert.equal(original.svc, 0);
});

test('enabled service is recalculated even when originally rounded to zero', async () => {
    const original = order();
    original.items = [{ name: 'Item', qty: 2, price: 0.02 }];
    original.sub = 0.04;
    original.svc = 0;
    original.svcPct = 10;
    original.svcEnabled = true;
    original.total = 0.04;
    const env = setup(original);
    await env.context.edit(12, 0, false);
    assert.equal(original.svcEnabled, true);
    assert.equal(original.total, 0.02);
});

test('legacy orders without a saved service percentage keep their original rate', async () => {
    const original = order();
    delete original.svcPct;
    const env = setup(original);
    await env.context.edit(12, 0, true);
    assert.equal(original.svc, 1);
    assert.equal(original.total, 11);
});

test('removing the last item cancels the order and preserves it in history', async () => {
    const original = order();
    original.items = [original.items[1]];
    const env = setup(original);
    await env.context.edit(12, 0, true);
    assert.equal(original.status, 'CANCELADO');
    assert.equal(original.items[0].name, 'Suco');
    assert.equal(env.saves, 1);
    assert.equal(env.prints, 1);
});

test('declined confirmation and closed orders do not change anything', async () => {
    const original = order();
    const env = setup(original, { confirm: false });
    await env.context.edit(12, 0, true);
    original.paid = true;
    await env.context.edit(12, 0, true);
    assert.equal(original.items.length, 2);
    assert.equal(env.saves, 0);
});

test('a concurrent change prevents removal from a stale order', async () => {
    const original = order();
    const env = setup(original, { sync: async () => { original.items[0].qty = 1; return true; } });
    await env.context.edit(12, 0, true);
    assert.equal(original.items.length, 2);
    assert.equal(env.saves, 0);
    assert.match(env.messages[0], /outro dispositivo/);
});

test('a failed refresh prevents changes from overwriting shared state', async () => {
    const original = order();
    const env = setup(original, { sync: async () => false });
    await env.context.edit(12, 0, true);
    assert.equal(original.items.length, 2);
    assert.equal(env.saves, 0);
    assert.match(env.messages[0], /conexão/);
});

test('table details expose separate quantity and removal controls for each order item', () => {
    const detailsStart = html.indexOf('        function renderMesaDetails()');
    assert.ok(detailsStart !== -1 && detailsStart < start);
    const panel = {};
    const context = {
        $: () => panel,
        selectedMesa: 3,
        mesaOrders: () => [order()],
        orderAgeMinutes: () => 1,
        orderCreatedAt: () => Date.now(),
        ORDER_DELAY_MINUTES: 60,
        formatOrderAge: () => '1 min',
        stLabel: () => ['Aberta'],
        canEditOrder: () => true,
        esc: value => value,
        money: value => String(value)
    };
    vm.runInNewContext(`${html.slice(detailsStart, start)}\nrenderMesaDetails();`, context);
    assert.match(panel.innerHTML, /removerItemMesa\(12, 0, false\)/);
    assert.match(panel.innerHTML, /removerItemMesa\(12, 0, true\)/);
    assert.match(panel.innerHTML, /removerItemMesa\(12, 1, true\)/);
    assert.match(panel.innerHTML, /beginOrderEdit\(12\)/);
    assert.doesNotMatch(panel.innerHTML, /removerItemMesa\(12, 1, false\)/);
});
