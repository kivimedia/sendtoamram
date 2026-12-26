import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";
import {
  MailSuppliersResponse,
  addMailSupplier,
  getMailSuppliers,
  removeMailSupplier,
  saveTaxNumber,
} from "@/lib/api";

/** The suppliers whose mailed bills are taken without asking. Shown only to accounts that work this way. */
const MailSuppliersCard = ({ businessId }: { businessId: string }) => {
  const [sender, setSender] = useState("");
  const [label, setLabel] = useState("");
  const [taxNumber, setTaxNumber] = useState("");
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const queryKey = ["mail-suppliers", businessId];
  const { data } = useQuery({ queryKey, queryFn: () => getMailSuppliers(businessId) });

  useEffect(() => setTaxNumber(data?.taxNumber ?? ""), [data?.taxNumber]);

  const change = useMutation({
    mutationFn: ({ run }: { run: () => Promise<MailSuppliersResponse>; done: string }) => run(),
    onSuccess: (fresh, { done }) => {
      queryClient.setQueryData(queryKey, fresh);
      queryClient.invalidateQueries({ queryKey: ["dashboard"] });
      toast({ title: done });
    },
    onError: (error) => {
      toast({ title: "השינוי לא נשמר", description: error instanceof Error ? error.message : undefined, variant: "destructive" });
    },
  });

  if (!data?.on) return null;

  return (
    <div className="bg-card rounded-xl shadow-card border border-border p-6">
      <h2 className="font-display font-semibold text-lg text-foreground">ספקים ששולחים חשבוניות במייל</h2>
      <p className="mt-2 text-sm text-foreground">
        חשבונית מספק שברשימה נקלטת לבד. חשבונית מכל שולח אחר מחכה לאישור בדשבורד, תחת "לבדיקה". חשבוניות שהעסק הוציא ללקוחות לא נקלטות.
      </p>

      <ul className="mt-4 divide-y divide-border">
        {data.suppliers.map((supplier) => (
          <li key={supplier.id} className="flex items-center gap-3 py-3">
            <div className="flex-1 min-w-0">
              <p className="font-medium text-foreground break-words">{supplier.label}</p>
              <p dir="ltr" className="text-sm text-right text-foreground/80 break-all">{supplier.sender}</p>
            </div>
            <Button
              variant="ghost"
              size="icon"
              aria-label={`הסרת ${supplier.label}`}
              disabled={change.isPending}
              onClick={() => change.mutate({ run: () => removeMailSupplier(businessId, supplier.id), done: "הספק הוסר מהרשימה" })}
            >
              <Trash2 className="w-4 h-4" />
            </Button>
          </li>
        ))}
        {data.suppliers.length === 0 && (
          <li className="py-3 text-sm text-foreground">הרשימה ריקה, ולכן כל חשבונית מחכה לאישור.</li>
        )}
      </ul>

      <form
        className="mt-4 grid sm:grid-cols-[1fr_1fr_auto] gap-3 items-end"
        onSubmit={(event) => {
          event.preventDefault();
          change.mutate(
            { run: () => addMailSupplier(businessId, { sender, label: label || undefined }), done: "הספק נוסף לרשימה" },
            { onSuccess: () => { setSender(""); setLabel(""); } },
          );
        }}
      >
        <label className="text-sm font-medium text-foreground">
          שם הספק
          <Input className="h-11 mt-1.5" value={label} onChange={(event) => setLabel(event.target.value)} />
        </label>
        <label className="text-sm font-medium text-foreground">
          הכתובת שממנה הוא שולח
          <Input className="h-11 mt-1.5" dir="ltr" required value={sender} onChange={(event) => setSender(event.target.value)} />
        </label>
        <Button type="submit" variant="coral" className="h-11" disabled={change.isPending}>הוספה</Button>
      </form>

      <form
        className="mt-6 flex flex-wrap gap-3 items-end"
        onSubmit={(event) => {
          event.preventDefault();
          change.mutate({ run: () => saveTaxNumber(businessId, taxNumber.trim()), done: "מספר העוסק נשמר" });
        }}
      >
        <label className="text-sm font-medium text-foreground">
          ח.פ. או מספר עוסק (כדי לזהות חשבוניות שהעסק הוציא)
          <Input className="h-11 mt-1.5" dir="ltr" inputMode="numeric" value={taxNumber} onChange={(event) => setTaxNumber(event.target.value)} />
        </label>
        <Button type="submit" variant="outline" className="h-11" disabled={change.isPending}>שמירה</Button>
      </form>
    </div>
  );
};

export default MailSuppliersCard;
