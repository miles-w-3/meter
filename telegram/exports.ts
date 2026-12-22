import { join } from 'node:path';
import type { TelegramState } from './state.ts';
import type { ExportReader } from './export-reader.ts';
import { exportConduitId } from './export-reader.ts';

interface ExportTransport { sendExport(chat:string,thread:string,kind:'photo'|'document',name:string,mime:string,data:Uint8Array):Promise<number> }
export class Exports {
  private readonly state:TelegramState; private readonly bot:string; private readonly home:string;
  private readonly reader:ExportReader|undefined; private readonly transport:ExportTransport;
  constructor(state:TelegramState,bot:string,home:string,reader:ExportReader|undefined,transport:ExportTransport) {
    this.state=state;this.bot=bot;this.home=home;this.reader=reader;this.transport=transport;
  }
  async runOnce() {
    for(const job of this.state.exportJobs(this.bot)) {
      if(!this.state.claimExport(this.bot,job.update_id)) continue;
      const finish=(result:'sent'|'failed'|'uncertain',message:string)=>this.state.finishExport(this.bot,job.update_id,job.binding,job.revision,result,message);
      if(!job.filename) {
        const path=exportConduitId(job.conduit) ? join(this.home,'exports',job.conduit) : '(unavailable: invalid Conduit ID)';
        finish('failed',`Export directory: ${path}\nAsk the agent to create this private directory (mode 0700) and write a regular file there. Then send /send filename in this topic. Linux only; PNG/JPEG photos and TXT/MD/CSV/PDF documents, maximum 5 MB. Only send files you intend to share with the Telegram owner.`);continue;
      }
      const ext=job.filename.toLowerCase().split('.').pop();
      const mime=ext==='png'?'image/png':ext==='jpg'||ext==='jpeg'?'image/jpeg':ext==='pdf'?'application/pdf':ext==='txt'||ext==='md'||ext==='csv'?'text/plain':undefined;
      if(!mime || !this.reader) {finish('failed',!mime?'Export not sent: unsupported file type. Use PNG, JPEG, PDF, TXT, MD or CSV.':'Export not sent: Linux export directory is unavailable or unsafe.');continue;}
      let data:Uint8Array;
      try {data=await this.reader.read(job.conduit,job.filename);}
      catch {finish('failed','Export not sent: file unavailable or unsafe. Use /send for directory and file requirements.');continue;}
      // Recheck after asynchronous reading; a send already in flight cannot be recalled.
      if(!this.state.isActive(job.binding,job.revision)) {finish('failed','Export cancelled: binding changed.');continue;}
      try {
        await this.transport.sendExport(job.chat,job.thread,mime.startsWith('image/')?'photo':'document',job.filename,mime,data);
        finish('sent','Export sent.');
      } catch {finish('uncertain','Export outcome unknown or rejected. It will not be retried automatically; check Telegram before sending again.');}
    }
  }
}
