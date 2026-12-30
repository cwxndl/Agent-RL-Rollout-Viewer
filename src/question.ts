/** Keep all user lines up to the first generated suffix. Mirror in media/viewer.html. */
export function extractQuestion(content: string): string {
    const end = content.search(/---用户提问结束---|# system-reminder|<NLU\(仅供参考\)>|<当前(?:系统)?时间>/);
    const question = end < 0 ? content : content.slice(0, end);
    return question.replace(/\r\n?/g, '\n').trim();
}
