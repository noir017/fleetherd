import { registerMessages } from '../core/i18n.js';

registerMessages('hold', {
  en: {
    'title': 'Waiting on a separate branch',
    'text': 'The code is on {branch} for now, not in {target} yet: {why}',
    'files': 'Files: {files}',
    'reason.overlap_files': '{dir} has uncommitted changes to the same files. Commit, stash or move them and it is merged back by itself.',
    'reason.operation_in_progress': 'a merge or rebase is under way in {dir}. Once it is finished, this is merged back by itself.',
    'reason.checkout_outside_root': '{target} is checked out in {dir}, outside the authorized directory. Merge {branch} there yourself.',
    'reason.checkout_ff_not_granted': 'updating {dir} was not allowed. Re-authorize, or merge {branch} yourself.',
    'reason.target_branch_busy': '{target} kept getting new commits. It is tried again by itself.',
    'reason.fallback_branch_not_granted': 'the separate branch is not covered by the authorization. Re-authorize to go on.',
    'reason.merge_conflict': 'it conflicts with what is new in {target}. Merge {branch} into {target} yourself and settle the conflict.',
    'reason.check_failed': 'together with what is new in {target}, the check commands fail.',
    'reason.other': 'the target branch could not be updated. It is tried again by itself.',
  },
  'zh-CN': {
    'title': '代码暂落在单独分支',
    'text': '代码暂时落在 {branch}，还没进 {target}：{why}',
    'files': '涉及文件：{files}',
    'reason.overlap_files': '{dir} 里有没提交的改动，和新代码改了同样的文件。提交、暂存或移走后会自动合回。',
    'reason.operation_in_progress': '{dir} 里正在合并或变基，结束后会自动合回。',
    'reason.checkout_outside_root': '{target} 检出在 {dir}，不在授权的目录里，需要你自己把 {branch} 合过去。',
    'reason.checkout_ff_not_granted': '没有获准更新 {dir}。重新授权，或者自己合并 {branch}。',
    'reason.target_branch_busy': '{target} 一直有新提交，稍后会自动再试。',
    'reason.fallback_branch_not_granted': '授权里没有这个单独分支，重新授权后继续。',
    'reason.merge_conflict': '和 {target} 上的新提交有冲突，需要你把 {branch} 合进 {target} 并解决冲突。',
    'reason.check_failed': '和 {target} 上的新提交放在一起，检查命令没通过。',
    'reason.other': '目标分支没能更新，稍后会自动再试。',
  },
});
