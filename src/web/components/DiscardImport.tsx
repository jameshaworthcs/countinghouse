// Discarding an import: asked first, naming the file and what goes with it, and said if it could not be done.

import { useDemoText } from '../lib/system';
import { Button, Callout, Dialog } from './ui';

export function DiscardDialog({ fileName, open, onOpenChange, onDiscard, discarding, error }: { fileName: string; open: boolean; onOpenChange: (o: boolean) => void; onDiscard: () => void; discarding: boolean; error: Error | null }) {
  const demoText = useDemoText();
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Discard this import?"
      description={fileName}
      footer={
        <>
          <Button onClick={() => onOpenChange(false)}>Keep it</Button>
          <Button variant="danger" loading={discarding} onClick={onDiscard}>
            Discard
          </Button>
        </>
      }
    >
      <p className="text-[13px] text-ink-2">Its file leaves the work area, with what was read from it and anything you changed. Nothing recorded already is touched. To import it later you would upload it again.</p>
      {error && (
        <Callout tone="bad" className="mt-3" title="It was not discarded">
          {demoText(error.message)}
        </Callout>
      )}
    </Dialog>
  );
}
