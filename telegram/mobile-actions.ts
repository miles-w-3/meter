import { TelegramRateLimit, type TelegramTransport } from "./relay.ts";
import { TelegramState } from "./state.ts";
import { MeterApiError, MeterClient } from "./meter-client.ts";
import { Provisioner, ProvisionNeedsReview } from "./provision.ts";
import { conduitCreate } from '../contracts/schemas.ts';

// Topic-level owner controls. Confirmation tokens are persisted before sending,
// bound to owner/chat/topic/binding revision, single use and expire after 5m.
export class MobileActions {
  private readonly state: TelegramState;
  private readonly telegram: TelegramTransport;
  private readonly bot: string;
  private readonly meter?: MeterClient;
  constructor(state: TelegramState, telegram: TelegramTransport, bot: string, meter?: MeterClient) { this.state=state;this.telegram=telegram;this.bot=bot;this.meter=meter; }
  async runOnce() {
    if (this.meter) for (const job of this.state.manualJobs(this.bot)) {
      const from=job.state as 'offer_pending'|'confirmed'|'created';
      if (!this.state.claimManual(this.bot,job.chat,job.thread,from)) continue;
      if (from==='offer_pending') {
        try {
          if (!job.token) throw new Error('Missing confirmation');
          await this.telegram.sendConfirmation(job.chat,job.thread,`Create and connect a new Meter Conduit named “${job.name}” to this topic? It has ordinary Meter capabilities. The message that prompted this offer is not submitted.`,job.token);
          this.state.manualOfferResult(this.bot,job.chat,job.thread,'offered');
        } catch(error) {
          if (error instanceof TelegramRateLimit) {this.state.deferBot(this.bot,error.retryAfter);this.state.manualOfferResult(this.bot,job.chat,job.thread,'offer_pending',Date.now()+error.retryAfter*1000);}
          else this.state.manualOfferResult(this.bot,job.chat,job.thread,'offer_uncertain');
        }
      } else try {
        if (from==='confirmed') {
          if (!conduitCreate.safeParse({name:job.name}).success) {this.state.failManual(this.bot,job.chat,job.thread,'invalid');continue;}
          if (this.state.hasUnresolvedCreateName(this.bot,job.name,undefined,{chat:job.chat,thread:job.thread})) {this.state.failManual(this.bot,job.chat,job.thread,'blocked');continue;}
          const created=await this.meter.createConduit(job.name);
          this.state.manualCreated(this.bot,job.chat,job.thread,created.project,created.conduit);
        } else {
          if (!job.project || !job.conduit) throw new Error('Missing created Conduit');
          const {replyHead}=await this.meter.describeConduit(job.project,job.conduit,null);
          const cursor=await this.meter.outcomeHead(job.project);
          this.state.bindManual(this.bot,job.chat,job.thread,cursor,replyHead);
          // Explicit /new has no confirmation token. A cosmetic rename failure
          // must not undo a successful binding or retry Conduit creation.
          if (job.token === null) {
            try { await this.telegram.editForumTopic(job.chat,job.thread,job.name); }
            catch { /* Telegram may already have the requested title. */ }
          }
        }
      } catch(error) { this.state.failManual(this.bot,job.chat,job.thread,from==='confirmed' ? error instanceof MeterApiError && ['project_name_exists','project_exists'].includes(error.code) ? 'create_rejected' : 'create_unknown' : 'bind_failed'); }
    }
    if (this.meter) for (const job of this.state.pendingNewJobs(this.bot)) {
      if (!this.state.claimNewJob(this.bot,job.update_id,job.state as 'pending'|'created')) continue;
      try {
        if (job.state==='pending') {
          if (!conduitCreate.safeParse({name:job.name}).success) {this.state.failNewJob(this.bot,job.update_id,'invalid');continue;}
          if (this.state.hasUnresolvedCreateName(this.bot,job.name,job.update_id)) {this.state.failNewJob(this.bot,job.update_id,'blocked');continue;}
          const created=await this.meter.createConduit(job.name);
          this.state.newJobCreated(this.bot,job.update_id,created.project,created.conduit);
        } else {
          if (!job.project || !job.conduit) throw new Error('Missing created Conduit');
          await new Provisioner(this.state,this.meter,this.telegram,this.bot).create(job.chat,job.project,job.conduit);
          this.state.finishNewJob(this.bot,job.update_id,'done');
        }
      } catch(error) { this.state.failNewJob(this.bot,job.update_id,job.state==='pending' ? error instanceof MeterApiError && ['project_name_exists','project_exists'].includes(error.code) ? 'create_rejected' : 'create_unknown' : error instanceof ProvisionNeedsReview?'topic_unknown':'topic_preflight',error instanceof ProvisionNeedsReview?error.id:undefined); }
    }
    if (this.meter) for (const job of this.state.pendingConnectJobs(this.bot)) {
      if (!this.state.claimConnectJob(this.bot,job.update_id)) continue;
      try {
        await new Provisioner(this.state,this.meter,this.telegram,this.bot).create(job.chat,job.project,job.conduit,job.generation);
        this.state.finishConnectJob(this.bot,job.update_id,'done');
      } catch { this.state.finishConnectJob(this.bot,job.update_id,'uncertain'); }
    }
    if (this.meter) for (const job of this.state.pendingRenameJobs(this.bot)) {
      const step = job.state==='pending_backend' ? 'backend' : 'topic';
      if (!this.state.claimRename(job.binding,job.revision,step)) continue;
      try {
        if (step==='backend') {
          await this.meter.resolveConduit(job.project,job.conduit);
          if (!this.state.isActive(job.binding,job.revision)) { this.state.finishRename(job.binding,job.revision,step,true);continue; }
          await this.meter.renameProject(job.project,job.name);
        } else {
          if (!this.state.isActive(job.binding,job.revision)) { this.state.finishRename(job.binding,job.revision,step,true);continue; }
          await this.telegram.editForumTopic(job.chat,job.thread,job.name);
        }
        this.state.finishRename(job.binding,job.revision,step,true);
      } catch(error) {
        if (step==='topic' && error instanceof TelegramRateLimit) this.state.deferRenameTopic(job.binding,job.revision,this.bot,error.retryAfter);
        else this.state.finishRename(job.binding,job.revision,step,false);
      }
    }
    for (const row of this.state.pendingTopicActions(this.bot)) {
      const confirmation=this.state.issueTopicConfirmation(this.bot,row.update_id);
      if (!confirmation) continue;
      if (!this.state.isActive(confirmation.binding,confirmation.revision)) { this.state.finishTopicConfirmation(this.bot,row.update_id,'cancelled');continue; }
      const text=confirmation.action==='remove'
        ? 'Confirm: Telegram will delete this topic and all its messages. Meter history, files, Conduit and schedules are retained. Access is revoked first.'
        : confirmation.action==='rename'
          ? `Confirm shared rename to “${confirmation.name}”. Meter checks name uniqueness first; then the Telegram topic label is updated.`
          : 'Confirm: disconnect this topic. Meter history, files, Conduit and schedules are retained; the Telegram topic remains.';
      try {
        await this.telegram.sendConfirmation(confirmation.chat,confirmation.thread,text,confirmation.token);
        this.state.finishTopicConfirmation(this.bot,row.update_id,'sent');
      } catch(error) {
        if (error instanceof TelegramRateLimit) this.state.deferTopicConfirmation(this.bot,row.update_id,confirmation.token,error.retryAfter);
        else this.state.finishTopicConfirmation(this.bot,row.update_id,'uncertain');
      }
    }
    for (const notice of this.state.provisionNotices(this.bot)) {
      if(!this.state.claimProvisionNotice(this.bot,notice.key)) continue;
      try {
        if(notice.thread) await this.telegram.sendMessage(notice.chat,notice.thread,notice.text);
        else await this.telegram.sendRoot(notice.chat,notice.text);
        this.state.finishProvisionNotice(this.bot,notice.key,'sent');
      } catch(error) {
        if(error instanceof TelegramRateLimit) this.state.deferProvisionNotice(this.bot,notice.key,error.retryAfter);
        else this.state.finishProvisionNotice(this.bot,notice.key,'uncertain');
      }
    }
    for (const deletion of this.state.pendingTopicDeletions(this.bot)) {
      if (!this.state.claimTopicDeletion(deletion.binding)) continue;
      try {
        await this.telegram.deleteForumTopic(deletion.chat,deletion.thread);
        this.state.finishTopicDeletion(deletion.binding,'done');
      } catch(error) {
        if (error instanceof TelegramRateLimit) this.state.deferTopicDeletion(deletion.binding,this.bot,error.retryAfter);
        else this.state.finishTopicDeletion(deletion.binding,'uncertain');
      }
    }
  }
}
