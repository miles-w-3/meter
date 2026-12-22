import test from 'node:test';
import assert from 'node:assert/strict';
import type { LiveState } from '@earendil-works/pi-durable';
import { requestProgress } from './conduit-requests.ts';
test('progress is limited to sole matching input and excludes reasoning and tool blocks', {timeout:5000},()=>{
 const live={run:{taskId:3,inputs:[7]},generation:{attempt:2,message:{content:[{type:'thinking',thinking:'secret reasoning'},{type:'text',text:'public '},{type:'toolCall',name:'private-tool',arguments:{secret:'tool output'}},{type:'text',text:'answer'}]}}} as unknown as LiveState;
 assert.deepEqual(requestProgress(live,'7'),{run:'3',attempt:2,text:'public answer'});
 assert.equal(requestProgress(live,'8'),undefined);
 assert.equal(requestProgress({...live,run:{...live.run!,inputs:[7,8]}} as unknown as LiveState,'7'),undefined);
 const onlyThinking={...live,generation:{...live.generation!,message:{content:[{type:'thinking',thinking:'secret'}]}}} as unknown as LiveState;
 assert.equal(requestProgress(onlyThinking,'7'),undefined);
});
