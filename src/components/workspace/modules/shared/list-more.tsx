import { useState } from 'react';
import { Button } from '@/components/ui/button';
import styles from './compact-list.module.css';

export function ListMore({ label, id }: { label: string; id: string }) {
  const [open, setOpen] = useState(false);
  return (
    <td className={styles.more}>
      <Button type="button" data-more variant="outline" className="px-2"
        aria-label={label + ' ' + id} aria-expanded={open} onClick={() => setOpen(!open)}>
        {label}
      </Button>
    </td>
  );
}
