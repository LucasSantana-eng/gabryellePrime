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

function dispatchContext(overrides = {}) {
    const order = { id: 21, type: 'DELIVERY', status: 'PENDENTE', paid: false, taxa: 7 };
    const driver = { id: 2, delivery_driver_id: 'driver-1', role: 'ENTREGADOR', name: 'Ana', active: true, pin: null };
    const messages = [];
    const context = {
        S: { orders: [order], caixa: { id: 1, status: 'ABERTO', movs: [] } },
        users: [driver],
        currentUser: { name: 'Caixa' },
        supabaseClient: null,
        caixaAberto: () => context.S.caixa.status === 'ABERTO',
        $: () => ({ value: 'driver-1' }),
        renderAll() {},
        loadUsersFromSupabase: async () => true,
        save: async () => true,
        toast: message => messages.push(message),
        money: value => String(value),
        ...overrides
    };
    const dispatch = load('        async function kdsDone(', '        function stLabel(', 'kdsDone', context);
    return { context, order, driver, dispatch, messages };
}

test('six-real delivery fee is selectable and restored from a customer record', () => {
    assert.match(html, /<option value="6">Taxa entrega: R\$ 6,00<\/option>/);
    assert.match(html, /<option value="7" selected>/);
    const elements = {};
    const context = {
        S: { clientes: [{ id: 1, cli: 'Cliente', tel: '', end: 'Rua', bairro: 'Centro', taxa: 6 }] },
        $: id => elements[id] || (elements[id] = { value: '', classList: { add() {}, remove() {} } }),
        formatBrazilPhone: value => value,
        esc: String,
        renderCart() {},
        cliLoaded: false, editingOrder: null
    };
    const selectCustomer = load('        function selCli(', '        function renderClientes(', 'selCli', context);
    selectCustomer(1);
    assert.equal(elements['o-taxa'].value, '6');
    elements['o-type'] = { value: 'DELIVERY' };
    const fee = load('        function cartTaxa()', '        function cartSub()', 'cartTaxa', context);
    assert.equal(fee(), 6);
    elements['o-type'].value = 'MESA';
    assert.equal(fee(), 0);
});

test('dispatch records the selected driver and fee once even for unpaid orders', async () => {
    const env = dispatchContext();
    await env.dispatch(21);
    await env.dispatch(21);
    assert.equal(env.order.status, 'PRONTO');
    assert.equal(env.order.deliveryDriver.name, 'Ana');
    assert.equal(env.context.S.caixa.deliveryDispatches.length, 1);
    assert.equal(env.context.S.caixa.deliveryDispatches[0].fee, 7);
    assert.equal(env.order.paid, false);
});

test('paid deliveries still record dispatch and non-delivery orders need no driver', async () => {
    const env = dispatchContext();
    env.order.paid = true;
    await env.dispatch(21);
    assert.equal(env.context.S.caixa.deliveryDispatches.length, 1);
    env.context.S.orders.push({ id: 22, type: 'MESA', status: 'PENDENTE' });
    await env.dispatch(22);
    assert.equal(env.context.S.orders[1].status, 'PRONTO');
    assert.equal(env.context.S.caixa.deliveryDispatches.length, 1);
});

test('dispatch requires an active driver and an open cash session', async () => {
    const env = dispatchContext();
    env.driver.active = false;
    await env.dispatch(21);
    assert.equal(env.order.status, 'PENDENTE');
    env.driver.active = true;
    env.context.S.caixa.status = 'FECHADO';
    await env.dispatch(21);
    assert.equal(env.order.status, 'PENDENTE');
    assert.equal(env.context.S.caixa.deliveryDispatches, undefined);
    assert.match(env.messages.join(' '), /entregador ativo/);
    assert.match(env.messages.join(' '), /Abra o caixa/);
});

test('a concurrent update or failed refresh blocks a stale dispatch', async () => {
    const env = dispatchContext({ supabaseClient: {} });
    env.context.syncSharedState = async () => { env.order.taxa = 9; return true; };
    await env.dispatch(21);
    assert.equal(env.order.status, 'PENDENTE');
    assert.equal(env.context.S.caixa.deliveryDispatches, undefined);
    env.context.syncSharedState = async () => false;
    await env.dispatch(21);
    assert.match(env.messages.join(' '), /conexão/);
});

test('cash report sums dispatched fees by driver independently of payments or retained orders', () => {
    const context = { S: { orders: [] }, PAYS: ['Dinheiro'] };
    const summary = load('        function caixaResumo(', '        function caixaDateKey(', 'caixaResumo', context)({
        movs: [],
        deliveryDispatches: [
            { driverId: '1', driverName: 'Ana', fee: 7 },
            { driverId: '1', driverName: 'Ana', fee: 8 },
            { driverId: '2', driverName: 'Bia', fee: 9 }
        ]
    });
    assert.deepEqual(JSON.parse(JSON.stringify(summary.deliveryDrivers)), [
        { id: '1', name: 'Ana', count: 2, feeCents: 1500 },
        { id: '2', name: 'Bia', count: 1, feeCents: 900 }
    ]);
    assert.equal(summary.sales, 0);
});

test('cash report and printout show dispatch fees and quantities', async () => {
    let printed = '';
    const summary = {
        drawerCash: 0, supplies: 0, withdrawals: 0, sales: 0, byPayment: {},
        delivery: { products: 0, deliveryFee: 0, byPayment: {} },
        tables: { products: 0, byPayment: {} },
        counter: { products: 0, byPayment: {} },
        attendants: {}, deliveryDrivers: [{ name: 'Ana', count: 2, feeCents: 1500 }]
    };
    const session = { id: 1, at: 1, closedAt: 2, initial: 0, summary };
    const context = {
        S: { caixa: session }, PAYS: [], esc: String, money: value => `R$ ${value}`,
        caixaDateTime: String, caixaClosedAt: c => c.closedAt,
        tkEnd: '<end>', thermalBrandMarkup: async () => '',
        qzSettings: { sectors: [{ id: 'general', printerId: 'printer' }] },
        ensureQzConnected: async () => {}, sendQzPrint: async (printer, markup) => { printed = markup; },
        setQzStatus() {}, toast() {}, console
    };
    const report = load('        function caixaRelatorioHtml(', '        function renderCaixaLedger(', 'caixaRelatorioHtml', context);
    assert.match(report(session), /Ana \(2 entrega\(s\)\).*R\$ 15/);
    const print = load('        async function printCaixa(', '        function printCaixaHistorico(', 'printCaixa', context);
    assert.equal(await print(session), true);
    assert.match(printed, /TAXAS POR ENTREGADOR/);
    assert.match(printed, /Ana \(2 entrega\(s\)\).*R\$ 15/);
});

test('creating a delivery records the chosen payment as a preference without a cash movement', () => {
    const context = {
        S: { orders: [], seq: 1, caixa: { movs: [] } },
        caixaAberto: () => false,
        upsertCli() {}, renderAll() {}, toast() {},
        where: () => 'Delivery'
    };
    const finalize = load('        function finalize(', '        async function createOrder(', 'finalize', context);
    const delivery = { type: 'DELIVERY', items: [{ qty: 1, price: 20 }], taxa: 6 };
    finalize(delivery, 'PIX');
    assert.equal(delivery.payPref, 'PIX');
    assert.equal(delivery.paid, false);
    assert.equal(delivery.total, 26);
    assert.equal(context.S.caixa.movs.length, 0);
    const counter = { type: 'BALCAO', items: [{ qty: 1, price: 20 }] };
    assert.equal(finalize(counter, 'PIX'), null);
});

test('new delivery form accepts a payment preference with the cash register closed', async () => {
    const fields = {
        'o-type': { value: 'DELIVERY' }, 'o-pay': { value: 'PIX' },
        'o-cli': { value: 'Cliente' }, 'o-tel': { value: '' },
        'o-end': { value: 'Rua' }, 'o-bairro': { value: 'Centro' },
        'o-print': { checked: false }, 'o-svc': { checked: true },
        'o-conf': { checked: false }
    };
    const context = {
        S: { orders: [], seq: 1, caixa: { movs: [] }, menu: { svc: 10 } },
        cart: [{ name: 'Pizza', qty: 1, price: 20 }],
        currentUser: { id: 1, name: 'Atendente' },
        cliLoaded: false, editingOrder: null,
        $: id => fields[id] || (fields[id] = { value: '', classList: { add() {} } }),
        syncSharedState: async () => true,
        caixaAberto: () => false,
        formatBrazilPhone: String,
        cartTaxa: () => 6, cartSvc: () => 0,
        upsertCli() {}, renderAll() {}, renderCart() {}, toast() {},
        where: () => 'Delivery'
    };
    load('        function finalize(', '        async function createOrder(', 'finalize', context);
    const create = load('        async function createOrder(', '        function receive(', 'createOrder', context);
    await create();
    assert.equal(context.S.orders.length, 1);
    assert.equal(context.S.orders[0].payPref, 'PIX');
    assert.equal(context.S.orders[0].paid, false);
    assert.equal(context.S.caixa.movs.length, 0);
});

test('delivery payment modal suggests the selected method but allows confirmation separately', () => {
    const elements = {};
    let paymentLine;
    const context = {
        pendingPaymentTarget: null,
        PAYS: ['Dinheiro', 'PIX'],
        isOrderOpen: order => !order.paid,
        $: id => elements[id] || (elements[id] = { classList: { toggle() {}, add() {}, remove() {} } }),
        money: String,
        addPaymentLine: (method, amount) => { paymentLine = { method, amount }; },
        updatePaymentPreview() {}
    };
    const open = load('        function openPaymentModal(', '        function addPaymentLine(', 'openPaymentModal', context);
    open([{ id: 21, type: 'DELIVERY', paid: false, total: 26, payPref: 'PIX' }]);
    assert.deepEqual(paymentLine, { method: 'PIX', amount: 26 });
    assert.match(elements['payment-modal-context'].textContent, /retorno do entregador/);
});

test('delivery payment can only be confirmed after dispatch and explicit return confirmation', () => {
    const env = dispatchContext();
    let returned = false;
    Object.assign(env.context, {
        pendingPaymentTarget: { mesaNumber: null, orderIds: ['21'] },
        isOrderOpen: order => !order.paid,
        readPaymentDraft: () => ({ result: { payments: [{ method: 'PIX', amountCents: 700 }], remainingCents: 0, changeCents: 0 } }),
        closePaymentModal() {},
        where: () => 'Delivery',
        confirm: () => returned
    });
    env.order.total = 7;
    env.order.items = [{ qty: 1 }];
    const pay = load('        function confirmOrderPayment(', '        async function cancelOrder(', 'confirmOrderPayment', env.context);
    pay();
    assert.equal(env.order.paid, false);
    assert.equal(env.context.S.caixa.movs.length, 0);
    env.order.status = 'PRONTO';
    env.order.readyAt = 123;
    pay();
    assert.equal(env.order.paid, false);
    assert.equal(env.context.S.caixa.movs.length, 0);
    returned = true;
    pay();
    assert.equal(env.order.paid, true);
    assert.equal(env.order.status, 'PRONTO');
    assert.equal(env.order.readyAt, 123);
    assert.equal(env.order.pay, 'PIX');
    assert.equal(env.context.S.caixa.movs.length, 1);
});

test('closing a cash session keeps paid delivery orders awaiting dispatch and freezes the report', async () => {
    const env = dispatchContext();
    env.order.paid = true;
    env.context.S.orders.push({ id: 22, type: 'BALCAO', status: 'PRONTO', paid: true, total: 15 });
    env.context.S.caixa.deliveryDispatches = [{ driverId: 'driver-1', driverName: 'Ana', orderId: 20, fee: 7 }];
    env.context.S.caixaHistory = [];
    Object.assign(env.context, {
        cashStatusSyncPending: false,
        selectedCashHistoryId: null,
        isOrderOpen: order => !order.paid && order.status !== 'CANCELADO',
        caixaResumo: () => ({ drawerCash: 0, deliveryDrivers: [{ id: 'driver-1', name: 'Ana', count: 1, feeCents: 700 }] }),
        $: () => ({ value: '0' }),
        caixaDateKey: () => '2026-11-26',
        newCaixa: () => ({ id: 2, movs: [] }),
        persistCashStatusForOnlineOrders: async () => {},
        closeCashModal() {},
        syncRealtimeOnlineOrders() {},
        printCaixa: async () => {}
    });
    const close = load('        async function confirmCloseCash(', '        // ---------- Impressão térmica', 'confirmCloseCash', env.context);
    await close();
    assert.equal(env.context.S.orders.length, 2);
    assert.equal(env.context.S.orders[0].id, 21);
    assert.equal(env.context.S.caixaHistory[0].summary.deliveryDrivers[0].feeCents, 700);
    assert.equal(env.context.S.caixaHistory[0].deliveryDispatches.length, 1);
});

test('employee form saves drivers in usuarios without a PIN and rejects duplicates', async () => {
    const fields = {
        'edit-user-id': { value: '' },
        'modal-user-name': { value: '  ana  ' },
        'modal-user-role': { value: 'ENTREGADOR' },
        'modal-user-pin': { value: '' }
    };
    const messages = [];
    const inserted = [];
    const context = {
        users: [
            { id: 1, role: 'ADMIN', active: true },
            { id: 2, role: 'ENTREGADOR', name: 'Ana', active: true, delivery_driver_id: 'driver-1' }
        ],
        currentUser: { id: 1, role: 'ADMIN' },
        isAdmin: () => true,
        pinLengthForRole: role => role === 'GARCOM' ? 4 : 8,
        document: { getElementById: id => fields[id] },
        window: { crypto: { randomUUID: () => 'driver-2' } },
        supabaseClient: {
            from: table => {
                assert.equal(table, 'usuarios');
                return { insert: records => ({ select: () => ({ single: async () => {
                    inserted.push(records[0]);
                    return { data: records[0], error: null };
                } }) }) };
            }
        },
        loadUsersFromSupabase: async () => true,
        toast: message => messages.push(message),
        alert: message => messages.push(message),
        setSupabaseStatus() {},
        closeUserModal() {},
        renderUsersTable() {},
        renderKDS() {}
    };
    const saveUser = load('        async function saveUser()', '        async function deleteUser(', 'saveUser', context);
    await saveUser();
    assert.equal(inserted.length, 0);
    assert.match(messages.pop(), /Já existe/);
    fields['modal-user-name'].value = 'Bia';
    await saveUser();
    assert.equal(inserted.length, 1);
    assert.equal(inserted[0].role, 'ENTREGADOR');
    assert.equal(inserted[0].pin, null);
    assert.equal(inserted[0].delivery_driver_id, 'driver-2');
    assert.equal(inserted[0].active, true);
    fields['modal-user-role'].value = 'GARCOM';
    await saveUser();
    assert.equal(inserted.length, 1);
    assert.match(messages.pop(), /PIN válido/);
});

test('delivery driver cannot log in even if a PIN is present', () => {
    let loggedIn = false;
    const fields = {
        'login-user-select': { value: '2' },
        'pin-input': { value: '1234' }
    };
    const context = {
        users: [{ id: 2, role: 'ENTREGADOR', active: true, pin: '1234' }],
        currentUser: null,
        document: { getElementById: id => fields[id] },
        updateRolePermissions: () => { loggedIn = true; },
        alert() {},
        clearPin() {}
    };
    const submitLogin = load('        function submitLogin()', '        function toggleFullscreen()', 'submitLogin', context);
    submitLogin();
    assert.equal(loggedIn, false);
    assert.equal(context.currentUser, null);
});

test('employee form hides the PIN for drivers and requires it for other roles', () => {
    let hidden = false;
    const fields = {
        'modal-user-role': { value: 'ENTREGADOR' },
        'modal-user-pin': { value: '' },
        'modal-user-pin-box': { classList: { toggle: (name, value) => { hidden = value; } } },
        'modal-user-pin-label': {}
    };
    const context = {
        document: { getElementById: id => fields[id] },
        pinLengthForRole: role => role === 'GARCOM' ? 4 : 8
    };
    const update = load('        function updateUserPinRequirements()', '        function clearPin()', 'updateUserPinRequirements', context);
    update();
    assert.equal(hidden, true);
    fields['modal-user-role'].value = 'GARCOM';
    update();
    assert.equal(hidden, false);
    assert.equal(fields['modal-user-pin'].pattern, '[0-9]{4}');
});

test('driver appears in the employee list but not in login choices', () => {
    const table = {};
    const select = { value: '1', options: [{ value: '1' }] };
    const context = {
        users: [
            { id: 1, name: 'Caixa', role: 'CAIXA', active: true },
            { id: 2, name: 'Ana', role: 'ENTREGADOR', active: false, delivery_driver_id: 'driver-1' },
            { id: 3, name: 'Bia', role: 'ENTREGADOR', active: true, delivery_driver_id: 'driver-2' }
        ],
        currentUser: null,
        document: { getElementById: id => id === 'users-table-body' ? table : select },
        isAdmin: () => true,
        esc: String,
        updateLoginPinRequirements() {}
    };
    load('        function populateUserSelect()', '        function updateLoginPinRequirements()', 'populateUserSelect', context);
    const render = load('        function renderUsersTable()', '        function openUserModalForAdd()', 'renderUsersTable', context);
    render();
    assert.match(table.innerHTML, /Ana/);
    assert.match(table.innerHTML, /Reativar/);
    assert.match(table.innerHTML, /Bia/);
    assert.match(table.innerHTML, /Sem login/);
    assert.match(select.innerHTML, /Caixa/);
    assert.doesNotMatch(select.innerHTML, /Ana|Bia/);
});

test('inactivating a driver persists the change in usuarios', async () => {
    const env = dispatchContext();
    let updated;
    Object.assign(env.context, {
        canManagePromotions: () => true,
        renderUsersTable() {},
        renderKDS() {},
        supabaseClient: {
            from: table => {
                assert.equal(table, 'usuarios');
                return { update: data => {
                    updated = data;
                    const query = {
                        eq: () => query,
                        select: () => query,
                        maybeSingle: async () => ({ data: { ...env.driver, ...data }, error: null })
                    };
                    return query;
                } };
            }
        }
    });
    const toggle = load('        async function toggleDeliveryDriver(', '        function renderUsersTable(', 'toggleDeliveryDriver', env.context);
    await toggle(2);
    assert.equal(updated.active, false);
    assert.equal(env.context.users[0].active, false);
    assert.equal(env.context.users[0].delivery_driver_id, 'driver-1');
});

test('dispatch refuses a driver who became inactive during refresh', async () => {
    const env = dispatchContext();
    env.context.loadUsersFromSupabase = async () => {
        env.driver.active = false;
        return true;
    };
    await env.dispatch(21);
    assert.equal(env.order.status, 'PENDENTE');
    assert.equal(env.context.S.caixa.deliveryDispatches, undefined);
    assert.match(env.messages.join(' '), /alterado/);
});
