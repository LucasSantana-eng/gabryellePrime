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

test('change requires an explicit answer and a valid sufficient amount', () => {
    const calculate = load('        function calculateDeliveryChange(', '        function renderDeliveryChange(', 'calculateDeliveryChange', {});
    assert.match(calculate('', '', 56).error, /precisa de troco/);
    assert.equal(calculate('no', '', 56).needsChange, false);
    for (const value of ['', '-1', '55.99', '100.001', 'Infinity']) {
        assert.ok(calculate('yes', value, 56).error, value);
    }
    const result = calculate('yes', '100.00', 56.10);
    assert.equal(result.tender, 100);
    assert.equal(result.change, 43.90);
    assert.equal(calculate('yes', '56.10', 56.10).change, 0);
});

test('change preview updates as the order total changes and hides for other payment types', () => {
    const fields = {};
    for (const id of ['o-change-box', 'o-change-amount-box']) {
        fields[id] = { hidden: null, classList: { toggle: (cls, hidden) => { fields[id].hidden = hidden; } } };
    }
    Object.assign(fields, {
        'o-type': { value: 'DELIVERY' }, 'o-pay': { value: 'Dinheiro' },
        'o-change-needed': { value: 'yes' }, 'o-change-tender': { value: '100' },
        'o-change-preview': {}
    });
    let subtotal = 50;
    const context = {
        $: id => fields[id], cartSub: () => subtotal, cartTaxa: () => 6, money: String, editingOrder: null
    };
    load('        function calculateDeliveryChange(', '        function renderDeliveryChange(', 'calculateDeliveryChange', context);
    const render = load('        function renderDeliveryChange(', '        function renderCart(', 'renderDeliveryChange', context);
    render();
    assert.equal(fields['o-change-box'].hidden, false);
    assert.match(fields['o-change-preview'].textContent, /44/);
    subtotal = 60;
    render();
    assert.match(fields['o-change-preview'].textContent, /34/);
    fields['o-pay'].value = 'PIX';
    render();
    assert.equal(fields['o-change-box'].hidden, true);
});

test('cash delivery saves change information, requests printing and remains unpaid', async () => {
    const fields = {
        'o-type': { value: 'DELIVERY' }, 'o-pay': { value: 'Dinheiro' },
        'o-cli': { value: 'Cliente' }, 'o-tel': { value: '' },
        'o-end': { value: 'Rua' }, 'o-bairro': { value: 'Centro' },
        'o-print': { checked: true }, 'o-svc': { checked: true }, 'o-conf': { checked: false },
        'o-change-needed': { value: '' }, 'o-change-tender': { value: '' }
    };
    let printed;
    const context = {
        S: { orders: [], seq: 1, caixa: { movs: [] }, menu: { svc: 10 } },
        cart: [{ name: 'Pizza', qty: 1, price: 50 }],
        currentUser: { id: 1, name: 'Atendente' }, cliLoaded: false, editingOrder: null,
        $: id => fields[id] || (fields[id] = { value: '', classList: { add() {} } }),
        syncSharedState: async () => true, caixaAberto: () => false,
        formatBrazilPhone: String, cartTaxa: () => 6, cartSub: () => 50, cartSvc: () => 0,
        upsertCli() {}, renderAll() {}, renderCart() {}, toast() {}, where: () => 'Delivery',
        scheduleAutomaticOrderPrint: order => { printed = order; }
    };
    load('        function calculateDeliveryChange(', '        function renderDeliveryChange(', 'calculateDeliveryChange', context);
    load('        function finalize(', '        async function createOrder(', 'finalize', context);
    const create = load('        async function createOrder(', '        function receive(', 'createOrder', context);
    await create();
    assert.equal(context.S.orders.length, 0);
    fields['o-change-needed'].value = 'yes';
    fields['o-change-tender'].value = '55';
    await create();
    assert.equal(context.S.orders.length, 0);
    assert.equal(printed, undefined);
    fields['o-change-tender'].value = '100.00';
    await create();
    const order = context.S.orders[0];
    assert.equal(order.paid, false);
    assert.equal(order.payPref, 'Dinheiro');
    assert.equal(order.deliveryCash.tender, 100);
    assert.equal(order.deliveryCash.change, 44);
    assert.equal(context.S.caixa.movs.length, 0);
    assert.equal(printed, order);
    assert.equal(fields['o-change-needed'].value, '');
    assert.equal(fields['o-change-tender'].value, '');
});

test('general delivery receipt includes requested change without saying paid', async () => {
    const context = {
        thermalBrandMarkup: async () => '', where: () => 'Delivery',
        esc: String, money: String, S: { menu: { ac: [] } },
        qzSettings: { layoutDensity: 'compact', options: {}, standardMessage: '', tableMessage: '' },
        tkEnd: '', window: {}
    };
    const markup = load('        async function thermalMarkup(', '        async function printThermal(', 'thermalMarkup', context);
    const order = {
        id: 1, type: 'DELIVERY', at: Date.now(), paid: false, payPref: 'Dinheiro',
        items: [{ name: 'Pizza', qty: 1, price: 50, det: [] }], total: 56,
        deliveryCash: { needsChange: true, tender: 100, change: 44 }
    };
    const receipt = await markup('caixa', order);
    assert.match(receipt, /Pagar na entrega • Dinheiro/);
    assert.match(receipt, /Cliente paga \(previsto\)<\/span><span>100/);
    assert.match(receipt, /Troco previsto<\/span><span>44/);
    assert.doesNotMatch(receipt, /PAGO •/);
    order.deliveryCash = { needsChange: false };
    assert.match(await markup('caixa', order), /não precisa de troco/);
    assert.doesNotMatch(await markup('cancel', order), /não precisa de troco/);
});

test('payment confirmation suggests planned cash but records only after driver returns', () => {
    const order = {
        id: 1, type: 'DELIVERY', status: 'PRONTO', paid: false, total: 56,
        payPref: 'Dinheiro', deliveryCash: { needsChange: true, tender: 100, change: 44 }, items: []
    };
    const fields = {};
    let line, returned = false;
    const context = {
        S: { orders: [order], caixa: { movs: [] } },
        PAYS: ['Dinheiro', 'PIX'], pendingPaymentTarget: null,
        isOrderOpen: order => !order.paid && order.status !== 'CANCELADO',
        $: id => fields[id] || (fields[id] = { classList: { toggle() {}, add() {}, remove() {} } }),
        money: String, addPaymentLine: (method, amount) => { line = { method, amount }; },
        updatePaymentPreview() {}, caixaAberto: () => true, confirm: () => returned,
        closePaymentModal() {}, renderAll() {}, toast() {}, where: () => 'Delivery'
    };
    const open = load('        function openPaymentModal(', '        function addPaymentLine(', 'openPaymentModal', context);
    open([order]);
    assert.equal(line.method, 'Dinheiro');
    assert.equal(line.amount, 100);
    assert.match(fields['payment-modal-context'].textContent, /apenas previsto/);
    const calculate = load('        function calculatePaymentAmounts(', '        function readPaymentDraft(', 'calculatePaymentAmounts', context);
    context.readPaymentDraft = () => ({ result: calculate(order.total, [{ method: line.method, amount: line.amount }]) });
    const confirm = load('        function confirmOrderPayment(', '        function recordedOrderPayments(', 'confirmOrderPayment', context);
    confirm();
    assert.equal(order.paid, false);
    assert.equal(context.S.caixa.movs.length, 0);
    returned = true;
    confirm();
    assert.equal(order.paid, true);
    assert.equal(order.change, 44);
    assert.equal(context.S.caixa.movs[0].cashReceived, 100);
    assert.equal(context.S.caixa.movs[0].v, 56);
});
