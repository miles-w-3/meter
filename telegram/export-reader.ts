import { constants } from 'node:fs';
import { mkdir, open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { ExportJournal } from './export-journal.ts';

export const EXPORT_LIMIT=5_000_000;
export const exportConduitId=(id:string)=>/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
export interface ExportReader { read(conduit:string,filename:string):Promise<Uint8Array>; close():Promise<void> }

// Linux only: each traversal is relative to an already-open directory via
// procfs. Never substitute pathname checks for the retained directory handles.
export async function openExportReader(home:string):Promise<ExportReader> {
  if(process.platform!=='linux' || process.getuid===undefined) throw new Error('Export is available only on Linux');
  const path=join(home,'exports');
  await mkdir(path,{mode:0o700}).catch(error=>{if(error?.code!=='EEXIST') throw error;});
  const dirFlags=constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW|constants.O_NONBLOCK;
  const root=await open(path,dirFlags);
  const privateDirectory=async(handle:FileHandle)=>{
    const stat=await handle.stat();
    if(!stat.isDirectory() || stat.uid!==process.getuid!() || (stat.mode&0o077)!==0) throw new Error('Export directory is not private');
  };
  try { await privateDirectory(root); }
  catch(error) {await root.close();throw error;}
  return {
    async read(conduit,filename) {
      if(!exportConduitId(conduit) || !ExportJournal.filename(filename)) throw new Error('Invalid export name');
      let dir:FileHandle|undefined,file:FileHandle|undefined;
      try {
        dir=await open(`/proc/self/fd/${root.fd}/${conduit}`,dirFlags);
        await privateDirectory(dir);
        file=await open(`/proc/self/fd/${dir.fd}/${filename}`,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
        const stat=await file.stat();
        if(!stat.isFile() || stat.uid!==process.getuid!() || stat.nlink!==1 || stat.size<1 || stat.size>EXPORT_LIMIT) throw new Error('Invalid export file');
        const buffer=Buffer.alloc(stat.size+1);let n=0;
        while(n<buffer.length) {const result=await file.read(buffer,n,buffer.length-n,null);if(!result.bytesRead) break;n+=result.bytesRead;}
        const after=await file.stat();
        if(n!==stat.size || after.size!==stat.size || after.nlink!==1 || !after.isFile() || after.uid!==process.getuid!()) throw new Error('Export file changed while reading');
        return buffer.subarray(0,n);
      } finally {await file?.close();await dir?.close();}
    },
    async close(){await root.close();}
  };
}
