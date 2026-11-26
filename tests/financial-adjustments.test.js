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

function setup(options = {}) {
    const order = {
        id: 8, type: 'DELIVERY', status: 'PRONTO', paid: true,
        sub: 90, taxa: 10, total: 100, items: [{ name: 'Pedido', qty: 1, price: 90 }],
        pay: 'Dinheiro + PIX', paymentDetails: [{ method: 'Dinheiro', amount: 25 }, { method: 'PIX', amount: 75 }],
        by: 'Atendente', change: 5
    };
    const fields = {};
    const messages = [];
    const context = {
        S: {
            orders: [order], caixa: { id: 2, status: 'ABERTO', initial: 100, movs: [] },
            caixaHistory: [{ id: 1, summary: { sales: 100 }, movs: [
                { type: 'Venda', orderId: 8, pay: 'Dinheiro', v: 25 },
                { type: 'Venda', orderId: 8, pay: 'PIX', v: 75 }
            ] }]
        },
        currentUser: { name: 'Admin', role: 'ADMIN' },
        PAYS: ['Dinheiro', 'PIX', 'Cartão de Crédito', 'Cartão de Débito'],
        pendingPaymentCorrection: null,
        isAdmin: () => context.currentUser.role === 'ADMIN',
        caixaAberto: () => context.S.caixa.status === 'ABERTO',
        supabaseClient: options.sync ? {} : null, syncSharedState: options.sync,
        confirm: () => true,
        $: id => fields[id] || (fields[id] = { classList: { add() {}, remove() {} }, innerHTML: '', textContent: '' }),
        esc: String, money: String, renderAll() {}, save: async () => true,
        toast: message => messages.push(message),
        qzSettings: { options: { printCancellation: false } }
    };
    load('        function recordedOrderPayments(', '        async function kdsDone(', context);
    load('        function caixaResumo(', '        function caixaDateKey(', context);
    return { context, order, fields, messages };
}

function setLines(env, lines) {
    env.fields['payment-correction-lines'] = {
        querySelectorAll: () => lines.map(line => ({
            querySelector: selector => ({ value: selector === 'select' ? line.method : line.amount })
        }))
    };
}

test('only administrator can cancel a paid order, and a cash register must be open', async () => {
    const env = setup();
    env.context.currentUser.role = 'CAIXA';
    await env.context.cancelOrder(8);
    assert.equal(env.order.status, 'PRONTO');
    assert.match(env.messages.pop(), /administrador/);
    env.context.currentUser.role = 'ADMIN';
    env.context.S.caixa.status = 'FECHADO';
    await env.context.cancelOrder(8);
    assert.equal(env.context.S.caixa.movs.length, 0);
    assert.match(env.messages.pop(), /Abra o caixa/);
});

test('administrator cancellation reverses split payments in current session while preserving closed cash', async () => {
    const env = setup();
    env.order.status = 'PENDENTE';
    const closed = env.context.S.caixaHistory[0];
    await env.context.cancelOrder(8);
    assert.equal(env.order.status, 'CANCELADO');
    assert.equal(env.order.paid, true);
    assert.equal(env.order.paymentHistory[0].action, 'cancelamento');
    assert.deepEqual(env.context.S.caixa.movs.map(movement => movement.v), [-25, -75]);
    const summary = env.context.caixaResumo(env.context.S.caixa);
    assert.equal(summary.sales, -100);
    assert.equal(summary.byPayment.Dinheiro, -25);
    assert.equal(summary.byPayment.PIX, -75);
    assert.equal(summary.delivery.products, -90);
    assert.equal(summary.delivery.deliveryFee, -10);
    assert.equal(summary.drawerCash, 75);
    assert.equal(closed.summary.sales, 100);
    await env.context.cancelOrder(8);
    assert.equal(env.context.S.caixa.movs.length, 2);
});

test('correcting split payments records offsetting adjustments and preserves the total', async () => {
    const env = setup();
    env.context.pendingPaymentCorrection = { id: 8, orderSnapshot: JSON.stringify(env.order), cashId: 2 };
    setLines(env, [{ method: 'Dinheiro', amount: '40.00' }, { method: 'PIX', amount: '60.00' }]);
    await env.context.confirmPaymentCorrection();
    assert.equal(env.context.S.caixa.movs.length, 4);
    assert.deepEqual(JSON.parse(JSON.stringify(env.order.paymentDetails.map(payment => [payment.method, payment.amount]))), [['Dinheiro', 40], ['PIX', 60]]);
    assert.equal(env.order.paymentHistory[0].previousChange, 5);
    assert.equal(env.order.change, 0);
    const summary = env.context.caixaResumo(env.context.S.caixa);
    assert.equal(summary.sales, 0);
    assert.equal(summary.byPayment.Dinheiro, 15);
    assert.equal(summary.byPayment.PIX, -15);
    assert.equal(summary.delivery.products, 0);
    assert.equal(summary.delivery.deliveryFee, 0);
    assert.equal(summary.drawerCash, 115);
    await env.context.cancelOrder(8);
    const afterCancellation = env.context.caixaResumo(env.context.S.caixa);
    assert.equal(afterCancellation.sales, -100);
    assert.equal(afterCancellation.byPayment.Dinheiro, -25);
    assert.equal(afterCancellation.byPayment.PIX, -75);
    assert.equal(afterCancellation.delivery.products, -90);
});

test('same-session cancellation nets products and sales to zero', async () => {
    const env = setup();
    env.context.S.caixaHistory = [];
    env.context.S.caixa.movs.push(
        { type: 'Venda', orderId: 8, pay: 'Dinheiro', v: 25 },
        { type: 'Venda', orderId: 8, pay: 'PIX', v: 75 }
    );
    await env.context.cancelOrder(8);
    const summary = env.context.caixaResumo(env.context.S.caixa);
    assert.equal(summary.sales, 0);
    assert.equal(summary.delivery.total, 0);
    assert.equal(summary.delivery.products, 0);
    assert.equal(summary.delivery.deliveryFee, 0);
});

test('zero-total discounted orders do not count their original total as a sale', async () => {
    const env = setup();
    env.order.total = 0;
    env.order.discount = 100;
    env.order.pay = '';
    env.order.paymentDetails = [];
    env.context.S.caixaHistory = [];
    env.context.S.caixa.movs.push({ type: 'Venda', orderId: 8, pay: '', v: 0 });
    await env.context.cancelOrder(8);
    const summary = env.context.caixaResumo(env.context.S.caixa);
    assert.equal(summary.sales, 0);
    assert.equal(summary.delivery.total, 0);
    assert.equal(summary.delivery.products, 0);
    assert.equal(summary.delivery.discount, 0);
});

test('invalid, unauthorized or stale corrections leave the ledger untouched', async () => {
    const env = setup();
    env.context.pendingPaymentCorrection = { id: 8, orderSnapshot: JSON.stringify(env.order), cashId: 2 };
    setLines(env, [{ method: 'PIX', amount: '99.99' }]);
    await env.context.confirmPaymentCorrection();
    assert.match(env.messages.pop(), /soma/);
    env.context.currentUser.role = 'CAIXA';
    await env.context.confirmPaymentCorrection();
    assert.match(env.messages.pop(), /administrador/);
    env.context.currentUser.role = 'ADMIN';
    setLines(env, [{ method: 'PIX', amount: '100.00' }]);
    env.order.total = 101;
    await env.context.confirmPaymentCorrection();
    assert.equal(env.context.S.caixa.movs.length, 0);
});

test('unknown original payment data is not guessed', async () => {
    const env = setup();
    delete env.order.paymentDetails;
    await env.context.cancelOrder(8);
    assert.equal(env.order.status, 'PRONTO');
    assert.equal(env.context.S.caixa.movs.length, 0);
    assert.match(env.messages.pop(), /pagamento original/);
});

test('a missing or inconsistent cash history prevents an unsupported refund', async () => {
    const env = setup();
    env.context.S.caixaHistory = [];
    await env.context.cancelOrder(8);
    assert.equal(env.order.status, 'PRONTO');
    assert.equal(env.context.S.caixa.movs.length, 0);
    assert.match(env.messages.pop(), /pagamento original/);
});

test('a concurrent removal of the payment history prevents the refund', async () => {
    const env = setup();
    env.context.supabaseClient = {};
    env.context.syncSharedState = async () => { env.context.S.caixaHistory = []; return true; };
    await env.context.cancelOrder(8);
    assert.equal(env.order.status, 'PRONTO');
    assert.equal(env.context.S.caixa.movs.length, 0);
    assert.match(env.messages.pop(), /alterado/);
});

test('administrator actions appear on paid order details, but not for other roles', () => {
    const env = setup();
    const elements = {};
    Object.assign(env.context, {
        expandedOrderId: 8,
        $: id => elements[id] || (elements[id] = { classList: { toggle() {} }, innerHTML: '' }),
        stLabel: () => ['Concluído', 'emerald'],
        isOrderOpen: order => !order.paid && order.status !== 'CANCELADO',
        canEditOrder: order => env.context.currentUser.role !== 'GARCOM' || (!order.paid && order.type === 'MESA'),
        canClearOrderHistory: () => false,
        where: () => 'Delivery',
        lucide: { createIcons() {} }
    });
    load('        function renderOrdersList()', '        function limparHistoricoPedidos()', env.context);
    env.context.renderOrdersList();
    assert.match(elements['orders-list-body'].innerHTML, /Corrigir pagamento/);
    assert.match(elements['orders-list-body'].innerHTML, /Cancelar pedido pago/);
    env.context.currentUser.role = 'CAIXA';
    env.context.renderOrdersList();
    assert.doesNotMatch(elements['orders-list-body'].innerHTML, /Corrigir pagamento|Cancelar pedido pago/);
});
