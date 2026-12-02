const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');

function load(context, start, end) {
    const from = html.indexOf(start);
    const to = html.indexOf(end, from);
    assert.ok(from >= 0 && to > from);
    vm.runInNewContext(html.slice(from, to), context);
}

function setup(state) {
    const context = {
        S: state, isAdmin: () => true, confirm: () => true,
        isOrderOpen: order => !order.paid && order.status !== 'CANCELADO',
        renderAll() {}, toast() {}, save: async () => true
    };
    load(context, '        function serviceFeeRecords(', '        function caixaResumo(');
    load(context, '        function caixaDateKey(', '        function caixaDateLabel(');
    return context;
}

const at = (day, hour = 12) => new Date(2026, 10, day, hour).getTime();

test('period totals count only paid table service, retaining the fee despite a discount', () => {
    const ctx = setup({
        orders: [
            { id: 1, type: 'MESA', paid: true, paidAt: at(2), svc: 10, total: 0, discount: 110 },
            { id: 2, type: 'MESA', paid: true, paidAt: at(3), svc: 0, serviceRemoved: true },
            { id: 3, type: 'MESA', paid: false, svc: 7 },
            { id: 4, type: 'MESA', paid: true, paidAt: at(3), svc: 9, status: 'CANCELADO' },
            { id: 5, type: 'DELIVERY', paid: true, paidAt: at(3), svc: 4 },
            { id: 6, type: 'MESA', paid: true, paidAt: at(10), svc: 4.25 }
        ],
        caixa: { movs: [] }, caixaHistory: []
    });
    const result = ctx.calculateServiceFees(ctx.serviceFeeRecords(ctx.S), '2026-11-02', '2026-11-08');
    assert.equal(result.cents, 1000);
    assert.equal(result.count, 2);
    assert.equal(result.unavailable, 0);
});

test('cash and order history cleanup preserve service records and original payment dates', async () => {
    const ctx = setup({
        orders: [
            { id: 10, type: 'MESA', paid: true, svc: 3.25, status: 'PRONTO', items: [] },
            { id: 11, type: 'MESA', paid: true, paidAt: at(4), svc: 2.50, status: 'PRONTO', items: [] }
        ],
        caixa: { id: 2, status: 'ABERTO', movs: [] },
        caixaHistory: [{ id: 1, movs: [
            { type: 'Venda', orderId: 10, t: at(3), pay: 'PIX', v: 10 },
            { type: 'Venda', orderId: 10, t: at(3), pay: 'Dinheiro', v: 22.50 }
        ] }]
    });
    load(ctx, '        async function limparHistoricoCaixa(', '        function verCaixaHistorico(');
    load(ctx, '        function limparHistoricoPedidos(', '        function toggleOrderDetails(');
    await ctx.limparHistoricoCaixa();
    assert.equal(ctx.S.caixaHistory.length, 0);
    ctx.limparHistoricoPedidos();
    assert.equal(ctx.S.orders.length, 0);
    const result = ctx.calculateServiceFees(ctx.serviceFeeRecords(ctx.S), '2026-11-02', '2026-11-08');
    assert.equal(result.cents, 575);
    assert.equal(result.count, 2);
    const restored = JSON.parse(JSON.stringify(ctx.S));
    assert.equal(ctx.calculateServiceFees(ctx.serviceFeeRecords(restored), '2026-11-02', '2026-11-08').cents, 575);
});

test('live edits and cancellations override archived amounts before order history is cleared', () => {
    const ctx = setup({
        orders: [{ id: 7, type: 'MESA', paid: true, paidAt: at(2), svc: 8, status: 'PRONTO', items: [] }],
        caixa: { movs: [] }, caixaHistory: []
    });
    ctx.archivePaidServiceFees();
    ctx.S.orders[0].svc = 12;
    assert.equal(ctx.calculateServiceFees(ctx.serviceFeeRecords(ctx.S), '2026-11-02', '2026-11-08').cents, 1200);
    ctx.S.orders[0].status = 'CANCELADO';
    ctx.archivePaidServiceFees();
    ctx.S.orders = [];
    assert.equal(ctx.calculateServiceFees(ctx.serviceFeeRecords(ctx.S), '2026-11-02', '2026-11-08').cents, 0);
});

test('unavailable payment dates and invalid fees are reported rather than estimated', () => {
    const ctx = setup({
        orders: [
            { id: 1, type: 'MESA', paid: true, svc: 5 },
            { id: 2, type: 'MESA', paid: true, paidAt: at(2), svc: 'invalida' }
        ],
        caixa: { movs: [] }, caixaHistory: []
    });
    const result = ctx.calculateServiceFees(ctx.serviceFeeRecords(ctx.S), '2026-11-02', '2026-11-08');
    assert.equal(result.cents, 0);
    assert.equal(result.unavailable, 2);
});
