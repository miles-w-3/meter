import { AgentDoc, type ConversationInit } from '@earendil-works/pi-durable';
import type { z } from 'zod';
import type { forkInput } from '../contracts/schemas.ts';

type Settings=Pick<z.infer<typeof forkInput>,'cwd'|'selection'|'images'>;
type Model={provider:string;modelId:string};

// Runs inside the physical fork commit. A failed validation rolls back the
// child and its operation receipt together; the parent is never configured.
export function branchSettings(input:Settings, validate:{
  cwd(value:string):Promise<string>;
  selection(value:{model:Model;thinkingLevel:NonNullable<Settings['selection']>['thinkingLevel']}):void;
  message(model:Model|undefined,images:Settings['images']):void;
}):ConversationInit {
  return async (tx,id)=>{
    if (input.cwd===undefined && input.selection===undefined) return;
    const agent=await tx.doc(AgentDoc,id);
    if (input.cwd!==undefined) agent.cwd=await validate.cwd(input.cwd);
    if (input.selection!==undefined) {
      if (input.selection.model) validate.selection({model:input.selection.model,thinkingLevel:input.selection.thinkingLevel});
      agent.model=input.selection.model ?? undefined;
      agent.thinkingLevel=input.selection.thinkingLevel;
    }
    validate.message(agent.model,input.images);
  };
}
