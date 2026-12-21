import React, { useEffect, useState } from 'react';
import { collection, doc, limit, onSnapshot, orderBy, query } from 'firebase/firestore';
import { getFunctions, httpsCallable } from 'firebase/functions';
import { getApp } from 'firebase/app';
import { db } from '../firebase';
import { formatCurrency } from '../utils/tariffs';

type PlatformWallet = {
  balance?: number;
  totalCollected?: number;
  totalWithdrawn?: number;
  currency?: string;
  updatedAt?: { toDate?: () => Date } | Date;
};

type PlatformEntry = {
  id: string;
  operationType?: string;
  amount?: number;
  currency?: string;
  referenceId?: string;
  status?: string;
  createdAt?: { toDate?: () => Date } | Date;
};

function formatDate(value: PlatformEntry['createdAt'] | PlatformWallet['updatedAt']) {
  if (!value) return 'Fecha no disponible';
  const date = value instanceof Date ? value : typeof value.toDate === 'function' ? value.toDate() : null;
  return date ? date.toLocaleString('es-NI') : 'Fecha no disponible';
}

export const PlatformFinancePanel: React.FC = () => {
  const functions = getFunctions(getApp());
  const [amount, setAmount] = useState('');
  const [method, setMethod] = useState('Transferencia bancaria');
  const [destination, setDestination] = useState('');
  const [reference, setReference] = useState('');
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [wallet, setWallet] = useState<PlatformWallet | null>(null);
  const [entries, setEntries] = useState<PlatformEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    const stopWallet = onSnapshot(
      doc(db, 'platformWallets', 'main'),
      (snap) => setWallet(snap.exists() ? (snap.data() as PlatformWallet) : null),
      () => { setError('No se pudo consultar la billetera. Verifica que tu cuenta tenga permisos de administrador.'); setLoading(false); }
    );
    const entriesQuery = query(
      collection(db, 'platformLedger'),
      orderBy('createdAt', 'desc'),
      limit(30)
    );
    const stopEntries = onSnapshot(
      entriesQuery,
      (snap) => { setEntries(snap.docs.map((item) => ({ id: item.id, ...item.data() } as PlatformEntry))); setLoading(false); },
      () => { setError('No se pudo cargar el libro de comisiones. Revisa los permisos y la conexión.'); setLoading(false); }
    );
    return () => { stopWallet(); stopEntries(); };
  }, []);

  const submitWithdrawal = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(''); setNotice('');
    const value = Number(amount);
    const available = Number(wallet?.balance || 0);
    if (!Number.isFinite(value) || value <= 0 || value > available) { setError('El monto debe ser positivo y no superar el saldo disponible.'); return; }
    if (!destination.trim() || !reference.trim()) { setError('Completa el destino y la referencia de la transferencia realizada.'); return; }
    setSaving(true);
    try {
      const call = httpsCallable(functions, 'recordPlatformWithdrawal');
      const idempotencyKey = `wd_${crypto.randomUUID().replace(/-/g, '')}`;
      await call({ amount: value, method, destination: destination.trim(), reference: reference.trim(), idempotencyKey });
      setNotice('Retiro registrado. El saldo se actualizará al confirmar Firebase.');
      setAmount(''); setDestination(''); setReference('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo registrar el retiro.');
    } finally { setSaving(false); }
  };

  const currency = wallet?.currency || 'NIO';
  const balance = Number(wallet?.balance || 0);
  const collected = Number(wallet?.totalCollected || 0);
  const withdrawn = Number(wallet?.totalWithdrawn || 0);

  return (
    <section className="mb-6 space-y-4">
      <div className="rounded-2xl bg-slate-950 p-5 text-white shadow-lg">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="text-xs font-semibold uppercase tracking-[.18em] text-emerald-300">Finanzas de la plataforma</p>
            <h2 className="mt-1 text-xl font-bold">Billetera del propietario</h2>
            <p className="mt-1 text-sm text-slate-300">Comisiones cobradas realmente por viajes completados.</p>
          </div>
          <span className="rounded-full border border-emerald-400/30 px-3 py-1 text-xs text-emerald-200">Solo administrador</span>
        </div>
        {loading ? <p className="mt-5 text-sm text-slate-300">Cargando movimientos...</p> : (
          <div className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="rounded-xl bg-white/10 p-4"><p className="text-xs text-slate-300">Saldo disponible registrado</p><p className="mt-1 text-2xl font-bold">{formatCurrency(balance, currency)}</p></div>
            <div className="rounded-xl bg-white/10 p-4"><p className="text-xs text-slate-300">Total de comisiones cobradas</p><p className="mt-1 text-2xl font-bold">{formatCurrency(collected, currency)}</p></div>
            <div className="rounded-xl bg-white/10 p-4"><p className="text-xs text-slate-300">Retiros registrados</p><p className="mt-1 text-2xl font-bold">{formatCurrency(withdrawn, currency)}</p></div>
          </div>
        )}
        {error && <p role="alert" className="mt-4 rounded-lg bg-red-500/15 p-3 text-sm text-red-200">{error}</p>}
        {!loading && !error && !wallet && <p className="mt-4 text-sm text-slate-300">La billetera se inicializará cuando se cobre la primera comisión. Aún no hay saldo acreditado.</p>}
      </div>
      <form onSubmit={submitWithdrawal} className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm space-y-3">
        <div><h3 className="font-bold text-slate-900">Registrar retiro manual</h3><p className="text-xs text-slate-500">Primero realiza la transferencia fuera de MotoSegura. Después registra aquí la operación.</p></div>
        <label className="block text-sm font-medium text-slate-700">Monto (C$)<input className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2" type="number" min="0.01" step="0.01" max={Number(wallet?.balance || 0)} value={amount} onChange={(e) => setAmount(e.target.value)} required /></label>
        <label className="block text-sm font-medium text-slate-700">Método<select className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2" value={method} onChange={(e) => setMethod(e.target.value)}><option>Transferencia bancaria</option><option>Retiro en efectivo</option><option>Otro</option></select></label>
        <label className="block text-sm font-medium text-slate-700">Destino / destinatario<input className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2" maxLength={180} value={destination} onChange={(e) => setDestination(e.target.value)} placeholder="Banco o destinatario" required /></label>
        <label className="block text-sm font-medium text-slate-700">Referencia / comprobante<input className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2" maxLength={100} value={reference} onChange={(e) => setReference(e.target.value)} placeholder="Número de comprobante" required /></label>
        <button disabled={saving || loading || !wallet} className="w-full rounded-xl bg-slate-900 px-4 py-3 font-semibold text-white disabled:opacity-50">{saving ? 'Registrando...' : 'Registrar retiro realizado'}</button>
        <p className="text-xs text-amber-700">No envía dinero ni se conecta con bancos. Solo registra una transferencia que ya realizaste.</p>
      </form>
      {notice && <p role="status" className="rounded-lg bg-emerald-50 p-3 text-sm text-emerald-800">{notice}</p>}
      <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white">
        <div className="border-b border-slate-100 px-4 py-4"><h3 className="font-bold text-slate-900">Últimas comisiones acreditadas</h3><p className="text-xs text-slate-500">Últimos 30 registros · consulta de solo lectura</p></div>
        {entries.length === 0 ? <p className="p-6 text-center text-sm text-slate-500">Todavía no hay comisiones registradas.</p> : (
          <div className="divide-y divide-slate-100">
            {entries.map((entry) => (
              <div key={entry.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0"><p className="truncate text-sm font-semibold text-slate-800">Viaje {entry.referenceId || entry.id}</p><p className="text-xs text-slate-500">{formatDate(entry.createdAt)} · {entry.status === 'confirmed' ? 'Confirmada' : entry.status || 'Registrada'}</p></div>
                <p className="font-mono text-sm font-bold text-emerald-700">+{formatCurrency(Number(entry.amount || 0), entry.currency || currency)}</p>
              </div>
            ))}
          </div>
        )}
      </div>
      <p className="text-xs text-slate-500">Los importes son registros internos de la plataforma. Este panel no realiza transferencias bancarias ni habilita retiros automáticos.</p>
    </section>
  );
};
