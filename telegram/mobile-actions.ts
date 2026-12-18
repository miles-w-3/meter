import { TelegramRateLimit, type TelegramTransport } from "./relay.ts";
import { TelegramState } from "./state.ts";
import { MeterClient } from "./meter-client.ts";
import { Provisioner } from "./provision.ts";

// Topic-level owner controls. Confirmation tokens are persisted before sending,
// bound to owner/chat/topic/binding revision, single use and expire after 5m.
export class MobileActions {
  private readonly state: TelegramState;
  private readonly telegram: TelegramTransport;
  private readonly bot: string;
  private readonly meter?: MeterClient;
  constructor(state: TelegramState, telegram: TelegramTransport, bot: string, meter?: MeterClient) { this.state=state;this.telegram=telegram;this.bot=bot;this.meter=meter; }
  async runOnce() {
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
