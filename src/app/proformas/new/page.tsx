'use client';

import { useState, useEffect, useMemo } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@omnikes/components/ui/button';
import { Card } from '@omnikes/components/ui/card';
import { useAuth } from '@omnikes/contexts/AuthContext';
import { Sidebar } from '@omnikes/components/layout/Sidebar';

interface Store {
  id: string;
  name: string;
  code: string;
}

interface Customer {
  id: string;
  name: string;
  email?: string;
  phone?: string;
}

interface ApiProductVariant {
  id: string;
  sku: string;
  price: number;
  unitPrice?: number | null;
  casePrice?: number | null;
  dozenPrice?: number | null;
  pack3Price?: number | null;
  unitsPerCase?: number | null;
  saleUnit?: string;
  cost?: number;
  barcode?: string;
  attributes?: unknown;
  isActive?: boolean;
}

interface ProductVariant {
  id: string;
  sku: string;
  price: number;
  unitPrice?: number | null;
  casePrice?: number | null;
  dozenPrice?: number | null;
  pack3Price?: number | null;
  unitsPerCase?: number | null;
  saleUnit?: string;
  cost?: number;
  barcode?: string;
  attributes?: unknown;
  isActive: boolean;
  product: {
    id: string;
    name: string;
  };
}

type ProformaPackaging = 'UNIT' | 'PACK3' | 'DOZEN' | 'CASE';

interface ProformaItemDraft {
  variantId: string;
  quantity: number;
  packaging: ProformaPackaging;
  baseUnits: number;
  unitPrice: number;
  variant: ProductVariant;
}

export default function NewProformaPage() {
  const router = useRouter();
  const { user, loading: authLoading } = useAuth();
  const [loading, setLoading] = useState(false);
  const [isSidebarCompact, setIsSidebarCompact] = useState(false);
  const [stores, setStores] = useState<Store[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [variants, setVariants] = useState<ProductVariant[]>([]);
  const [loadingData, setLoadingData] = useState(true);
  const [showNewCustomerForm, setShowNewCustomerForm] = useState(false);
  const [newCustomer, setNewCustomer] = useState({
    name: '',
    email: '',
    phone: '',
    address: '',
    city: '',
  });
  const [formData, setFormData] = useState({
    storeId: '',
    customerId: undefined as string | undefined,
    validUntil: '',
    notes: '',
  });
  const [items, setItems] = useState<ProformaItemDraft[]>([]);
  const [selectedVariantId, setSelectedVariantId] = useState('');
  const [selectedPackaging, setSelectedPackaging] = useState<ProformaPackaging>('UNIT');
  const [itemQuantity, setItemQuantity] = useState(1);
  const [taxEnabled, setTaxEnabled] = useState(false);
  const [taxRate, setTaxRate] = useState(0);

  useEffect(() => {
    if (!authLoading && !user) {
      router.push('/login');
    }
  }, [authLoading, user, router]);

  const fetchStores = async () => {
    try {
      const response = await fetch('/api/stores');
      if (response.ok) {
        const data = await response.json();
        setStores(data.stores || []);
      }
    } catch (err) {
      console.error('Error fetching stores:', err);
    }
  };

  const fetchCustomers = async () => {
    try {
      const response = await fetch('/api/customers');
      if (response.ok) {
        const data = await response.json();
        setCustomers(data.customers || []);
      }
    } catch (err) {
      console.error('Error fetching customers:', err);
    }
  };

  const fetchTaxRate = async () => {
    try {
      const response = await fetch('/api/tax');
      if (response.ok) {
        const data = await response.json();
        const enabled = data.enabled === true;
        setTaxEnabled(enabled);
        setTaxRate(enabled && typeof data.taxRate === 'number' ? data.taxRate : 0);
      } else {
        setTaxEnabled(false);
        setTaxRate(0);
      }
    } catch (err) {
      console.error('Error fetching tax configuration:', err);
      setTaxEnabled(false);
      setTaxRate(0);
    }
  };

  const fetchVariants = async () => {
    try {
      const response = await fetch('/api/products');
      if (response.ok) {
        const data = await response.json();
        const products = data.products || [];
        
        // Fetch variants for each product
        const allVariants: ProductVariant[] = [];
        for (const product of products) {
          const variantResponse = await fetch(`/api/products/${product.id}/variants`);
          if (variantResponse.ok) {
            const variantData = await variantResponse.json();
            const productVariants = (variantData.variants || [])
              .filter((v: ApiProductVariant) => v.isActive !== false)
              .map((v: ApiProductVariant) => ({
                id: v.id,
                sku: v.sku,
                price: v.price,
                unitPrice: v.unitPrice,
                casePrice: v.casePrice,
                dozenPrice: v.dozenPrice,
                pack3Price: v.pack3Price,
                unitsPerCase: v.unitsPerCase,
                saleUnit: v.saleUnit,
                cost: v.cost,
                barcode: v.barcode,
                attributes: v.attributes,
                isActive: v.isActive,
                product: { id: product.id, name: product.name },
              }));
            allVariants.push(...productVariants);
          }
        }
        setVariants(allVariants);
      }
    } catch (err) {
      console.error('Error fetching variants:', err);
    }
  };

  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (user) {
        setLoadingData(true);
        void Promise.all([fetchStores(), fetchCustomers(), fetchVariants(), fetchTaxRate()]).finally(() => {
          setLoadingData(false);
        });
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [user]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);

    try {
      const payload = {
        ...formData,
        applyTax: taxEnabled,
        items: items.map(item => ({
          variantId: item.variantId,
          quantity: item.quantity,
          packaging: item.packaging,
          unitPrice: item.unitPrice,
        })),
      };

      const response = await fetch('/api/proformas', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });

      if (response.ok) {
        const data = await response.json();
        router.push(`/proformas/${data.id}`);
      } else if (response.status === 403) {
        alert('Vous n\'avez pas les droits nécessaires pour créer une proforma.');
      } else {
        const data = await response.json();
        alert(data.error || 'Erreur lors de la création de la proforma.');
      }
    } catch (err) {
      console.error('Error creating proforma:', err);
      alert('Erreur lors de la création de la proforma.');
    } finally {
      setLoading(false);
    }
  };

  const handleCreateCustomer = async () => {
    setLoading(true);

    try {
      const response = await fetch('/api/customers', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(newCustomer),
      });

      if (response.ok) {
        const data = await response.json();
        setCustomers([...customers, data]);
        setFormData({ ...formData, customerId: data.id });
        setNewCustomer({ name: '', email: '', phone: '', address: '', city: '' });
        setShowNewCustomerForm(false);
      } else if (response.status === 403) {
        alert('Vous n\'avez pas les droits nécessaires pour créer un client.');
      } else {
        const data = await response.json();
        alert(data.error || 'Erreur lors de la création du client.');
      }
    } catch (err) {
      console.error('Error creating customer:', err);
      alert('Erreur lors de la création du client.');
    } finally {
      setLoading(false);
    }
  };

  const selectedVariant = variants.find(v => v.id === selectedVariantId);
  const packagingOptions = useMemo(() => {
    if (!selectedVariant) return [];
    const options: { value: ProformaPackaging; label: string; price: number; baseUnits: number }[] = [];
    const unitPrice = Number(selectedVariant.unitPrice ?? selectedVariant.price);
    if (Number.isFinite(unitPrice) && unitPrice >= 0) options.push({ value: 'UNIT', label: 'Unité', price: unitPrice, baseUnits: 1 });
    if ((selectedVariant.saleUnit ?? 'UNIT') === 'UNIT') {
      if (selectedVariant.pack3Price != null) options.push({ value: 'PACK3', label: 'Lot de 3', price: Number(selectedVariant.pack3Price), baseUnits: 3 });
      if (selectedVariant.dozenPrice != null) options.push({ value: 'DOZEN', label: 'Douzaine', price: Number(selectedVariant.dozenPrice), baseUnits: 12 });
      if (selectedVariant.casePrice != null && Number(selectedVariant.unitsPerCase ?? 0) > 0) options.push({ value: 'CASE', label: 'Caisse de ' + selectedVariant.unitsPerCase + ' unités', price: Number(selectedVariant.casePrice), baseUnits: Number(selectedVariant.unitsPerCase) });
    }
    return options;
  }, [selectedVariant]);

  const activePackaging = packagingOptions.some(option => option.value === selectedPackaging)
    ? selectedPackaging
    : (packagingOptions[0]?.value ?? 'UNIT');

  const handleAddItem = () => {
    if (!selectedVariant || itemQuantity <= 0) {
      alert('Veuillez sélectionner un article et une quantité valide.');
      return;
    }
    const option = packagingOptions.find(entry => entry.value === activePackaging);
    if (!option) {
      alert('Ce conditionnement ne possède pas de prix configuré pour cet article.');
      return;
    }
    const existingItemIndex = items.findIndex(item => item.variantId === selectedVariantId && item.packaging === activePackaging);
    if (existingItemIndex >= 0) {
      const updatedItems = [...items];
      updatedItems[existingItemIndex] = { ...updatedItems[existingItemIndex], quantity: updatedItems[existingItemIndex].quantity + itemQuantity };
      setItems(updatedItems);
    } else {
      setItems([...items, {
        variantId: selectedVariantId,
        quantity: itemQuantity,
        packaging: activePackaging,
        baseUnits: option.baseUnits,
        unitPrice: option.price,
        variant: selectedVariant,
      }]);
    }
    setSelectedVariantId('');
    setSelectedPackaging('UNIT');
    setItemQuantity(1);
  };

  const handleRemoveItem = (variantId: string, packaging: ProformaPackaging) => {
    setItems(items.filter(item => item.variantId !== variantId || item.packaging !== packaging));
  };

  const { subtotal, tax, total } = useMemo(() => {
    const subtotal = items.reduce((sum, item) => sum + (item.unitPrice * item.quantity), 0);
    const tax = taxEnabled ? subtotal * taxRate : 0;
    const total = subtotal + tax;
    return { subtotal, tax, total };
  }, [items, taxRate, taxEnabled]);

  if (authLoading || loadingData) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center">
        <p className="text-muted">Chargement...</p>
      </div>
    );
  }

  if (!user) {
    return null;
  }

  return (
    <div className="min-h-screen bg-background flex">
      <Sidebar
        compact={isSidebarCompact}
        onToggleCompact={() => setIsSidebarCompact(!isSidebarCompact)}
      />

      <div className="flex-1 flex flex-col h-screen overflow-hidden">
        <header className="bg-surface border-b border-border px-6 py-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-4">
              <Button variant="outline" onClick={() => router.push('/proformas')}>
                ← Retour
              </Button>
              <div>
                <h1 className="text-2xl font-bold text-foreground">Nouvelle proforma</h1>
                <p className="text-sm text-muted">Créer une nouvelle proforma</p>
              </div>
            </div>
          </div>
        </header>

        <main className="flex-1 overflow-y-auto p-6">
          <Card className="max-w-2xl mx-auto p-6">
            <form onSubmit={handleSubmit} className="space-y-6">
              <div>
                <label className="block text-sm font-medium text-foreground mb-2">
                  Magasin
                </label>
                <select
                  required
                  value={formData.storeId}
                  onChange={(e) => setFormData({ ...formData, storeId: e.target.value })}
                  className="w-full px-3 py-2 border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-primary"
                >
                  <option value="">Sélectionner un magasin</option>
                  {stores.map((store) => (
                    <option key={store.id} value={store.id}>
                      {store.name} ({store.code})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-sm font-medium text-foreground mb-2">
                  Client
                </label>
                <div className="flex gap-2">
                  <select
                    value={formData.customerId || ''}
                    onChange={(e) => setFormData({ ...formData, customerId: e.target.value || undefined })}
                    className="flex-1 px-3 py-2 border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-primary"
                  >
                    <option value="">Sélectionner un client (optionnel)</option>
                    {customers.map((customer) => (
                      <option key={customer.id} value={customer.id}>
                        {customer.name}
                      </option>
                    ))}
                  </select>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => setShowNewCustomerForm(!showNewCustomerForm)}
                  >
                    + Nouveau
                  </Button>
                </div>
              </div>

              {showNewCustomerForm && (
                <div className="bg-background p-4 rounded-md border border-border">
                  <h3 className="text-sm font-medium text-foreground mb-3">Nouveau client</h3>
                  <div className="space-y-3">
                    <div>
                      <label className="block text-xs font-medium text-muted mb-1">
                        Nom *
                      </label>
                      <input
                        type="text"
                        required
                        value={newCustomer.name}
                        onChange={(e) => setNewCustomer({ ...newCustomer, name: e.target.value })}
                        className="w-full px-2 py-1 text-sm border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-primary"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-muted mb-1">
                        Email
                      </label>
                      <input
                        type="email"
                        value={newCustomer.email}
                        onChange={(e) => setNewCustomer({ ...newCustomer, email: e.target.value })}
                        className="w-full px-2 py-1 text-sm border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-primary"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-muted mb-1">
                        Téléphone
                      </label>
                      <input
                        type="tel"
                        value={newCustomer.phone}
                        onChange={(e) => setNewCustomer({ ...newCustomer, phone: e.target.value })}
                        className="w-full px-2 py-1 text-sm border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-primary"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-muted mb-1">
                        Adresse
                      </label>
                      <input
                        type="text"
                        value={newCustomer.address}
                        onChange={(e) => setNewCustomer({ ...newCustomer, address: e.target.value })}
                        className="w-full px-2 py-1 text-sm border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-primary"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-muted mb-1">
                        Ville
                      </label>
                      <input
                        type="text"
                        value={newCustomer.city}
                        onChange={(e) => setNewCustomer({ ...newCustomer, city: e.target.value })}
                        className="w-full px-2 py-1 text-sm border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-primary"
                      />
                    </div>
                    <div className="flex gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => setShowNewCustomerForm(false)}
                        disabled={loading}
                      >
                        Annuler
                      </Button>
                      <Button type="button" size="sm" disabled={loading} onClick={handleCreateCustomer}>
                        {loading ? 'Création...' : 'Créer'}
                      </Button>
                    </div>
                  </div>
                </div>
              )}

              <div>
                <label className="block text-sm font-medium text-foreground mb-2">
                  Articles
                </label>
                <div className="space-y-3">
                  <div className="flex gap-2">
                    <select
                      value={selectedVariantId}
                      onChange={(e) => setSelectedVariantId(e.target.value)}
                      className="flex-1 px-3 py-2 border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-primary"
                    >
                      <option value="">Sélectionner un article</option>
                      {variants.map((variant) => (
                        <option key={variant.id} value={variant.id}>
                          {variant.product.name} - {variant.sku} - {Number(variant.unitPrice ?? variant.price).toFixed(2)} HTG
                        </option>
                      ))}
                    </select>
                    <select
                      value={activePackaging}
                      onChange={(e) => setSelectedPackaging(e.target.value as ProformaPackaging)}
                      disabled={!selectedVariant || packagingOptions.length === 0}
                      className="px-3 py-2 border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-primary"
                    >
                      {packagingOptions.map(option => <option key={option.value} value={option.value}>{option.label} — {option.price.toFixed(2)} HTG</option>)}
                    </select>
                    <input
                      type="number"
                      min="1"
                      value={itemQuantity}
                      onChange={(e) => setItemQuantity(parseInt(e.target.value) || 1)}
                      className="w-24 px-3 py-2 border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-primary"
                    />
                    <Button
                      type="button"
                      variant="outline"
                      onClick={handleAddItem}
                      disabled={loading}
                    >
                      Ajouter
                    </Button>
                  </div>

                  {items.length > 0 && (
                    <div className="bg-background p-4 rounded-md border border-border">
                      <h3 className="text-sm font-medium text-foreground mb-3">Articles ajoutés</h3>
                      <div className="space-y-2">
                        {items.map((item, index) => (
                          <div key={item.variantId + '-' + item.packaging} className="flex items-center justify-between gap-3 bg-surface p-2 rounded border border-border">
                            <div className="min-w-0 flex-1">
                              <div className="font-medium text-sm">{item.variant.product.name}</div>
                              <div className="text-xs text-muted">{item.variant.sku} · {item.packaging === 'CASE' ? 'caisse (' + item.baseUnits + ' unités)' : item.packaging === 'DOZEN' ? 'douzaine' : item.packaging === 'PACK3' ? 'lot de 3' : 'unité'}</div>
                              <label className="mt-1 flex items-center gap-2 text-xs text-muted">Prix unitaire sur cette proforma
                                <input type="number" min="0" max="99999999.99" step="0.01" value={item.unitPrice} onChange={(e) => { const value = e.target.value; setItems(current => current.map((entry, entryIndex) => entryIndex === index ? { ...entry, unitPrice: value === '' ? 0 : Math.max(0, Number(value)) } : entry)); }} className="w-32 px-2 py-1 border border-border-strong rounded-md text-sm text-foreground" />
                                <span>HTG</span>
                              </label>
                              <div className="text-xs text-muted">{item.quantity} × {item.unitPrice.toFixed(2)} HTG</div>
                            </div>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => handleRemoveItem(item.variantId, item.packaging)}
                              disabled={loading}
                            >
                              Supprimer
                            </Button>
                          </div>
                        ))}
                      </div>
                      <div className="mt-3 pt-3 border-t border-border space-y-1 text-sm">
                        <div className="flex justify-between">
                          <span>Sous-total:</span>
                          <span>{subtotal.toFixed(2)} HTG</span>
                        </div>
                        <div className="flex justify-between">
                          {taxEnabled && (
                            <>
                              <span>Taxe ({(taxRate * 100).toFixed(2)}%):</span>
                              <span>{tax.toFixed(2)} HTG</span>
                            </>
                          )}
                        </div>
                        <div className="flex justify-between font-bold">
                          <span>Total:</span>
                          <span>{total.toFixed(2)} HTG</span>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {taxRate > 0 && (
                <div className="rounded-md border border-border p-3">
                  <label className="flex items-center gap-3 text-sm font-medium text-foreground">
                    <input type="checkbox" checked={taxEnabled} onChange={(e) => setTaxEnabled(e.target.checked)} />
                    Appliquer la taxe ({(taxRate * 100).toFixed(2)}%)
                  </label>
                  <p className="mt-1 text-xs text-muted">Vous pouvez activer ou désactiver la taxe pour cette proforma sans modifier les paramètres fiscaux de l&apos;organisation.</p>
                </div>
              )}

              <div>
                <label className="block text-sm font-medium text-foreground mb-2">
                  Valide jusqu&apos;au
                </label>
                <input
                  type="date"
                  value={formData.validUntil}
                  onChange={(e) => setFormData({ ...formData, validUntil: e.target.value })}
                  className="w-full px-3 py-2 border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-primary"
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-foreground mb-2">
                  Notes
                </label>
                <textarea
                  value={formData.notes}
                  onChange={(e) => setFormData({ ...formData, notes: e.target.value })}
                  rows={4}
                  className="w-full px-3 py-2 border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-primary"
                  placeholder="Notes ou conditions particulières..."
                />
              </div>

              <div className="flex gap-3">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => router.push('/proformas')}
                  disabled={loading}
                >
                  Annuler
                </Button>
                <Button type="submit" disabled={loading}>
                  {loading ? 'Création...' : 'Créer la proforma'}
                </Button>
              </div>
            </form>
          </Card>
        </main>
      </div>
    </div>
  );
}
