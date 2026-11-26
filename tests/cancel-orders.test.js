const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
function load(start, end, name, context) {
    const from = html.indexOf(start);
    const to = html.indexOf(end, from);
    assert.ok(from !== -1 && to !== -1, name);
    vm.runInNewContext(`${html.slice(from, to)}\nthis.${name} = ${name};`, context);
    return context[name];
}

function setup(order, options = {}) {
    const messages = [];
    let saves = 0;
    let printed = 0;
    const context = {
        S: { orders: [order] },
        supabaseClient: options.sync ? {} : null,
        syncSharedState: options.sync,
        isAdmin: () => options.admin === true,
        confirm: () => options.confirm !== false,
        renderAll() {},
        save: async () => { saves++; return true; },
        qzSettings: { options: { printCancellation: true } },
        printThermal: () => { printed++; },
        toast: message => messages.push(message)
    };
    const cancel = load('        async function cancelOrder(', '        async function kdsDone(', 'cancelOrder', context);
    return { cancel, context, messages, get saves() { return saves; }, get printed() { return printed; } };
}

test('unpaid delivery and pickup orders can be cancelled', async () => {
    for (const type of [{ type: 'DELIVERY' }, { type: 'BALCAO', serviceType: 'RETIRADA' }]) {
        const order = { id: 1, ...type, status: 'PENDENTE', paid: false };
        const env = setup(order);
        await env.cancel(1);
        assert.equal(order.status, 'CANCELADO');
        assert.equal(env.saves, 1);
        assert.equal(env.printed, 1);
    }
});

test('pickup form stores the chosen payment without charging, allowing cancellation', async () => {
    const fields = {
        'o-type': { value: 'RETIRADA' }, 'o-pay': { value: 'PIX' },
        'o-counter-cli': { value: 'Cliente' }, 'o-end': { value: '' }, 'o-bairro': { value: '' },
        'o-print': { checked: false }, 'o-svc': { checked: true }, 'o-conf': { checked: false }
    };
    const context = {
        S: { orders: [], seq: 1, caixa: { movs: [] }, menu: { svc: 10 } },
        cart: [{ name: 'Pizza', qty: 1, price: 20 }],
        currentUser: { id: 1, name: 'Atendente' }, cliLoaded: false, editingOrder: null,
        $: id => fields[id] || (fields[id] = { value: '', classList: { add() {} } }),
        syncSharedState: async () => true, caixaAberto: () => false,
        cartTaxa: () => 0, cartSvc: () => 0,
        renderAll() {}, renderCart() {}, toast() {}, where: () => 'Retirada'
    };
    load('        function finalize(', '        async function createOrder(', 'finalize', context);
    const create = load('        async function createOrder(', '        function receive(', 'createOrder', context);
    await create();
    const order = context.S.orders[0];
    assert.equal(order.serviceType, 'RETIRADA');
    assert.equal(order.paid, false);
    assert.equal(order.payPref, 'PIX');
    assert.equal(context.S.caixa.movs.length, 0);
    const env = setup(order);
    await env.cancel(order.id);
    assert.equal(order.status, 'CANCELADO');
});

test('pickup payment is recorded only after confirming collection and receipt', () => {
    const order = { id: 1, type: 'BALCAO', serviceType: 'RETIRADA', status: 'PRONTO', paid: false, total: 20, payPref: 'PIX', items: [{ qty: 1 }] };
    let confirmed = false;
    const context = {
        S: { orders: [order], caixa: { movs: [] } },
        pendingPaymentTarget: { mesaNumber: null, orderIds: ['1'] },
        caixaAberto: () => true, isOrderOpen: order => !order.paid,
        readPaymentDraft: () => ({ result: { payments: [{ method: 'PIX', amountCents: 2000 }], remainingCents: 0, changeCents: 0 } }),
        confirm: () => confirmed, closePaymentModal() {}, renderAll() {}, toast() {},
        money: String, where: () => 'Retirada'
    };
    const pay = load('        function confirmOrderPayment(', '        async function cancelOrder(', 'confirmOrderPayment', context);
    pay();
    assert.equal(order.paid, false);
    assert.equal(context.S.caixa.movs.length, 0);
    confirmed = true;
    pay();
    assert.equal(order.paid, true);
    assert.equal(order.pay, 'PIX');
    assert.equal(context.S.caixa.movs.length, 1);
});

test('pickup payment modal suggests the previously selected payment method', () => {
    const fields = {};
    let line;
    const context = {
        pendingPaymentTarget: null, PAYS: ['Dinheiro', 'PIX'],
        isOrderOpen: order => !order.paid,
        $: id => fields[id] || (fields[id] = { classList: { toggle() {}, add() {}, remove() {} } }),
        money: String, addPaymentLine: (method, amount) => { line = { method, amount }; },
        updatePaymentPreview() {}
    };
    const open = load('        function openPaymentModal(', '        function addPaymentLine(', 'openPaymentModal', context);
    open([{ id: 1, type: 'BALCAO', serviceType: 'RETIRADA', paid: false, total: 20, payPref: 'PIX' }]);
    assert.deepEqual(line, { method: 'PIX', amount: 20 });
    assert.match(fields['payment-modal-context'].textContent, /confirme na retirada/);
});

test('paid and already cancelled orders are not changed', async () => {
    for (const order of [
        { id: 1, type: 'DELIVERY', status: 'PENDENTE', paid: true },
        { id: 1, type: 'BALCAO', serviceType: 'RETIRADA', status: 'CANCELADO', paid: false }
    ]) {
        const env = setup(order);
        await env.cancel(1);
        assert.equal(env.saves, 0);
        assert.equal(env.printed, 0);
        assert.ok(env.messages.length);
    }
});

test('cancel is abandoned if declined, refresh fails, or the order was paid elsewhere', async () => {
    const declined = { id: 1, status: 'PENDENTE', paid: false };
    const first = setup(declined, { confirm: false });
    await first.cancel(1);
    assert.equal(first.saves, 0);
    const stale = { id: 1, status: 'PENDENTE', paid: false };
    const second = setup(stale, { sync: async () => { stale.paid = true; return true; } });
    await second.cancel(1);
    assert.equal(stale.status, 'PENDENTE');
    assert.equal(second.saves, 0);
    assert.match(second.messages[0], /outro dispositivo/);
    const failed = { id: 1, status: 'PENDENTE', paid: false };
    const third = setup(failed, { sync: async () => false });
    await third.cancel(1);
    assert.equal(failed.status, 'PENDENTE');
    assert.match(third.messages[0], /conexão/);
});

test('kitchen lets administrators cancel paid and unpaid orders already in production', () => {
    const elements = {};
    let admin = false;
    const context = {
        users: [],
        S: { orders: [
            { id: 1, type: 'DELIVERY', status: 'PENDENTE', paid: false, items: [] },
            { id: 2, type: 'BALCAO', serviceType: 'RETIRADA', status: 'PENDENTE', paid: false, items: [] },
            { id: 3, type: 'DELIVERY', status: 'PENDENTE', paid: true, items: [] },
            { id: 4, type: 'MESA', status: 'PENDENTE', paid: false, items: [] },
            { id: 5, type: 'BALCAO', serviceType: 'RETIRADA', status: 'PENDENTE', paid: true, items: [] },
            { id: 6, type: 'DELIVERY', status: 'CANCELADO', paid: false, items: [] }
        ] },
        document: { querySelectorAll: () => [] },
        $: id => elements[id] || (elements[id] = {}),
        orderAgeMinutes: () => 0,
        ORDER_DELAY_MINUTES: 60,
        formatOrderAge: () => '0 min',
        where: () => 'Pedido',
        isAdmin: () => admin,
        esc: String
    };
    const render = load('        function renderKDS()', '        // ---------- Mesas ----------', 'renderKDS', context);
    render();
    const markup = elements['kds-cards-container'].innerHTML;
    assert.match(markup, /cancelOrder\(1\)/);
    assert.match(markup, /cancelOrder\(2\)/);
    assert.doesNotMatch(markup, /cancelOrder\(3\)/);
    assert.doesNotMatch(markup, /cancelOrder\(4\)/);
    assert.doesNotMatch(markup, /cancelOrder\(5\)/);
    admin = true;
    render();
    const adminMarkup = elements['kds-cards-container'].innerHTML;
    for (const id of [1, 2, 3, 4, 5]) assert.match(adminMarkup, new RegExp(`cancelOrder\\(${id}\\)`));
    assert.doesNotMatch(adminMarkup, /cancelOrder\(6\)/);
});
