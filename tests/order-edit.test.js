const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
function load(start, end, context) {
    const from = html.indexOf(start);
    const to = html.indexOf(end, from);
    assert.ok(from !== -1 && to !== -1);
    vm.runInNewContext(html.slice(from, to), context);
}

function setup({ paid = false, role = 'CAIXA', price = 90, refundMethod = '1', sync, print = true } = {}) {
    const order = {
        id: 8, type: 'DELIVERY', status: 'PRONTO', paid,
        sub: 90, taxa: 10, svc: 0, total: 100, by: 'Atendente',
        items: [{ name: 'Pizza Média', category: 'Pizzas', qty: 1, price: 90, det: ['Queijo'], obs: '' }],
        ...(paid ? { pay: 'PIX', paymentDetails: [{ method: 'PIX', amount: 100 }] } : {})
    };
    const messages = [];
    const printed = [];
    const context = {
        S: {
            orders: [order],
            caixa: { id: 2, status: 'ABERTO', initial: 100, movs: [] },
            caixaHistory: paid ? [{ id: 1, movs: [{ type: 'Venda', orderId: 8, pay: 'PIX', v: 100 }] }] : []
        },
        currentUser: { name: 'Atendente', role },
        PAYS: ['Dinheiro', 'PIX', 'Cartão de Crédito', 'Cartão de Débito'],
        cart: [{ name: 'Pizza Grande', category: 'Pizzas', qty: 1, price, det: ['Queijo'], obs: '' }],
        editingOrder: { id: 8, order: JSON.parse(JSON.stringify(order)), snapshot: JSON.stringify(order), cashId: paid ? 2 : null },
        supabaseClient: sync ? {} : null,
        syncSharedState: sync,
        caixaAberto: () => context.S.caixa.status === 'ABERTO',
        confirm: () => true,
        prompt: () => refundMethod,
        money: String,
        toast: message => messages.push(message),
        renderAll() {},
        save: async () => true,
        isPrintAgentConnected: () => true,
        printBothThermal: async bill => { printed.push(bill); return print; },
        cancelOrderEdit() {},
        isAdmin: () => role === 'ADMIN',
        qzSettings: { options: { printCancellation: false } }
    };
    load('        function editedOrderTotals(', '        async function createOrder(', context);
    load('        function recordedOrderPayments(', '        async function kdsDone(', context);
    load('        function caixaResumo(', '        function caixaDateKey(', context);
    context.cancelOrderEdit = () => {};
    return { context, order, printed, messages };
}

test('editing an unpaid dispatched order keeps its id and prints additions and removals', async () => {
    const env = setup({ price: 110 });
    await env.context.saveOrderEdit();
    assert.equal(env.order.id, 8);
    assert.equal(env.order.status, 'PRONTO');
    assert.equal(env.order.paid, false);
    assert.equal(env.order.total, 120);
    assert.equal(env.order.items[0].name, 'Pizza Grande');
    assert.equal(env.printed.length, 1);
    assert.equal(env.printed[0].id, 8);
    assert.deepEqual(Array.from(env.printed[0].editChanges, entry => entry.action), ['removido', 'adicionado']);
    assert.equal(env.context.S.caixa.movs.length, 0);
});

test('a refund in a different method records actual cash flow and preserves future cancellation', async () => {
    const env = setup({ paid: true, role: 'ADMIN', price: 70, refundMethod: '1' });
    await env.context.saveOrderEdit();
    assert.equal(env.order.total, 80);
    assert.equal(env.context.S.caixa.movs[0].pay, 'Dinheiro');
    assert.equal(env.context.S.caixa.movs[0].v, -20);
    assert.deepEqual(JSON.parse(JSON.stringify(env.order.paymentDetails)), [{ method: 'PIX', amount: 80 }]);
    assert.deepEqual(JSON.parse(JSON.stringify(env.order.paymentNetDetails)), [{ method: 'PIX', amount: 100 }, { method: 'Dinheiro', amount: -20 }]);
    assert.ok(env.context.recordedOrderPayments(env.order));
    const summary = env.context.caixaResumo(env.context.S.caixa);
    assert.equal(summary.drawerCash, 80);
    assert.equal(summary.delivery.products, -20);
    await env.context.cancelOrder(8);
    assert.equal(env.order.status, 'CANCELADO');
    const cancelled = env.context.caixaResumo(env.context.S.caixa);
    assert.equal(cancelled.byPayment.Dinheiro, -20);
    assert.equal(cancelled.byPayment.PIX, -80);
    assert.equal(cancelled.sales, -100);
    assert.equal(cancelled.delivery.products, -90);
    assert.equal(cancelled.delivery.deliveryFee, -10);
});

test('paid edit collects the difference and freezes existing movements in the current cash session', async () => {
    const env = setup({ paid: true, price: 110, refundMethod: '2' });
    env.context.S.caixaHistory = [];
    env.context.S.caixa.movs.push({ type: 'Venda', orderId: 8, pay: 'PIX', v: 100 });
    await env.context.saveOrderEdit();
    assert.equal(env.order.total, 120);
    assert.equal(env.context.S.caixa.movs[1].v, 20);
    assert.ok(env.context.recordedOrderPayments(env.order));
    const summary = env.context.caixaResumo(env.context.S.caixa);
    assert.equal(summary.sales, 120);
    assert.equal(summary.delivery.products, 110);
    assert.equal(summary.delivery.deliveryFee, 10);
});

test('payment correction reconciles signed net flows after a cross-method refund', async () => {
    const env = setup({ paid: true, role: 'ADMIN', price: 70 });
    await env.context.saveOrderEdit();
    env.context.pendingPaymentCorrection = { id: 8, orderSnapshot: JSON.stringify(env.order), cashId: 2 };
    env.context.$ = id => id === 'payment-correction-lines'
        ? { querySelectorAll: () => [{ querySelector: selector => ({ value: selector === 'select' ? 'PIX' : '80' }) }] }
        : { classList: { add() {}, remove() {} } };
    await env.context.confirmPaymentCorrection();
    assert.equal(env.order.paymentNetDetails, undefined);
    assert.ok(env.context.recordedOrderPayments(env.order));
    const summary = env.context.caixaResumo(env.context.S.caixa);
    assert.equal(summary.byPayment.Dinheiro, 0);
    assert.equal(summary.byPayment.PIX, -20);
    assert.equal(summary.delivery.products, -20);
});

test('cash change is recalculated when editing an unpaid delivery', async () => {
    const env = setup({ price: 110 });
    env.order.deliveryCash = { needsChange: true, tender: 105, change: 5 };
    env.context.editingOrder.order = JSON.parse(JSON.stringify(env.order));
    env.context.editingOrder.snapshot = JSON.stringify(env.order);
    env.context.prompt = () => '150,00';
    load('        function calculateDeliveryChange(', '        function renderDeliveryChange(', env.context);
    await env.context.saveOrderEdit();
    assert.equal(env.order.deliveryCash.tender, 150);
    assert.equal(env.order.deliveryCash.change, 30);
    assert.equal(env.order.paid, false);
});

test('a removed service fee stays removed across edits even when it rounds to zero', () => {
    const env = setup();
    const order = { sub: 100, svc: 0, svcPct: 10, svcEnabled: true, removedService: 10, discount: 0, taxa: 0 };
    const tiny = env.context.editedOrderTotals(order, [{ qty: 1, price: 0.01 }]);
    assert.equal(tiny.removedService, 0);
    assert.equal(tiny.serviceRemoved, true);
    const later = env.context.editedOrderTotals({ ...order, ...tiny }, [{ qty: 1, price: 100 }]);
    assert.equal(later.svc, 0);
    assert.equal(later.total, 100);
    const initiallyRounded = env.context.editedOrderTotals(
        { sub: 0.01, svc: 0, svcPct: 10, svcEnabled: true, serviceRemoved: true },
        [{ qty: 1, price: 100 }]
    );
    assert.equal(initiallyRounded.total, 100);
});

test('unauthorized and concurrently changed paid orders are not modified', async () => {
    const unauthorized = setup({ paid: true, role: 'GARCOM', price: 110 });
    await unauthorized.context.saveOrderEdit();
    assert.equal(unauthorized.order.total, 100);
    assert.equal(unauthorized.printed.length, 0);
    assert.match(unauthorized.messages.join(' '), /permissão/);
    let order;
    const changed = setup({ paid: true, price: 110, sync: async () => { order.total = 101; return true; } });
    order = changed.order;
    await changed.context.saveOrderEdit();
    assert.equal(changed.context.S.caixa.movs.length, 0);
    assert.equal(changed.printed.length, 0);
    assert.match(changed.messages.join(' '), /alterado/);
});

test('waiters may edit unpaid tables but not delivery, pickup or paid orders', async () => {
    const env = setup({ role: 'GARCOM', price: 110 });
    assert.equal(env.context.canEditOrder(env.order), false);
    assert.equal(env.context.canEditOrder({ type: 'BALCAO', serviceType: 'RETIRADA', paid: false }), false);
    assert.equal(env.context.canEditOrder({ type: 'MESA', paid: false }), true);
    assert.equal(env.context.canEditOrder({ type: 'MESA', paid: true }), false);
    await env.context.saveOrderEdit();
    assert.equal(env.order.total, 100);
    assert.equal(env.printed.length, 0);
});

test('a waiter can save a table edit and print on the local computer', async () => {
    const env = setup({ role: 'GARCOM', price: 110 });
    env.order.type = 'MESA';
    env.order.mesa = 3;
    env.context.editingOrder.order = JSON.parse(JSON.stringify(env.order));
    env.context.editingOrder.snapshot = JSON.stringify(env.order);
    await env.context.saveOrderEdit();
    assert.equal(env.order.items[0].name, 'Pizza Grande');
    assert.equal(env.printed[0].mesa, 3);
    assert.equal(env.printed[0].id, 8);
});

test('an edit is saved with a warning if the local print agent is disconnected', async () => {
    const env = setup({ price: 110 });
    env.context.isPrintAgentConnected = () => false;
    await env.context.saveOrderEdit();
    assert.equal(env.order.total, 120);
    assert.equal(env.printed.length, 0);
    assert.match(env.messages.join(' '), /impressão não foi confirmada/);
});

test('a failed print is reported without reverting the saved edit', async () => {
    const env = setup({ price: 110, print: false });
    await env.context.saveOrderEdit();
    assert.equal(env.order.total, 120);
    assert.match(env.messages.join(' '), /impressão não foi confirmada/);
});
