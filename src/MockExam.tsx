import { useEffect, useMemo, useRef, useState } from "react";
import type { TakkenExam, TakkenQuestion } from "./data/questions";
import { passLine, studyOrder } from "./data/studyGuide";
import { formatQuestionText } from "./lib/formatQuestionText";
import { hasUnreadableCorrectChoice } from "./lib/unreadableChoices";
import { mockMinutes, scaleTarget, toFullScale } from "./lib/mockScale";
import { trackMetric } from "./firebase";

// 進行中の模試。localStorageに保存してリロードしても再開できるようにする。
export type MockRun = {
  examId: string;
  startedAt: string;
  answers: Record<string, number>;
};

// 制限時間は問題数に比例（50問なら本番と同じ2時間）。法改正で外した問題がある年度は50問より少ない。

const elapsedMockSeconds = (startedAt: string) =>
  Math.max(0, Math.round((Date.now() - new Date(startedAt).getTime()) / 1000));

const formatRemaining = (ms: number) => {
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
};

type Props = {
  exam: TakkenExam;
  /** 当該年度の全問（問番号順）。 */
  questions: TakkenQuestion[];
  run: MockRun;
  onChange: (run: MockRun) => void;
  /**
   * 採点結果を確認し、学習記録へ反映して終了。
   * reviewWrongOf を渡すと、その年度の誤答だけを絞った状態でドリルに戻る。
   */
  onCommit: (run: MockRun, options?: { reviewWrongOf?: string }) => void;
  /** 記録に反映せず破棄して終了。 */
  onAbort: () => void;
};

export function MockExam({
  exam,
  questions,
  run,
  onChange,
  onCommit,
  onAbort,
}: Props) {
  const [index, setIndex] = useState(() => {
    const firstUnanswered = questions.findIndex((q) => !run.answers[q.id]);
    return firstUnanswered === -1 ? 0 : firstUnanswered;
  });
  const [showResult, setShowResult] = useState(false);
  // 採点画面で「間違えた問だけ」に絞るか。復習は誤答から入るので既定でオン。
  const [wrongOnly, setWrongOnly] = useState(true);
  const [now, setNow] = useState(() => Date.now());
  const resumeTrackedRef = useRef(false);
  const timeUpTrackedRef = useRef(false);

  const minutes = mockMinutes(questions.length);
  const deadline = new Date(run.startedAt).getTime() + minutes * 60 * 1000;
  const remaining = Math.max(0, deadline - now);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (resumeTrackedRef.current) return;
    resumeTrackedRef.current = true;

    trackMetric("mock_resume", {
      answered_count: Object.keys(run.answers).length,
      elapsed_sec: elapsedMockSeconds(run.startedAt),
      exam_id: run.examId,
      total_questions: questions.length,
    });
  }, [questions.length, run.answers, run.examId, run.startedAt]);

  // 時間切れになったら自動で採点画面へ。
  const timeUp = remaining === 0;
  useEffect(() => {
    if (timeUp) {
      if (!timeUpTrackedRef.current) {
        timeUpTrackedRef.current = true;
        trackMetric("mock_time_up", {
          answered_count: Object.keys(run.answers).length,
          exam_id: run.examId,
          total_questions: questions.length,
        });
        trackMetric("mock_score_view", {
          answered_count: Object.keys(run.answers).length,
          exam_id: run.examId,
          source: "time_up",
          unanswered_count: questions.length - Object.keys(run.answers).length,
        });
      }
      setShowResult(true);
    }
  }, [questions.length, run.answers, run.examId, timeUp]);

  const question = questions[index];
  const answeredCount = Object.keys(run.answers).length;
  const selected = run.answers[question.id];

  const select = (choice: number) => {
    trackMetric("mock_answer", {
      answered_count_before: answeredCount,
      changed_answer: selected !== undefined,
      exam_id: run.examId,
      question_index: index + 1,
      question_number: question.number,
      remaining_sec: Math.round(remaining / 1000),
    });

    onChange({
      ...run,
      answers: { ...run.answers, [question.id]: choice },
    });
    // ひと呼吸おいて次の問題へ自動前進（本番のマークシートのテンポ感）。
    window.setTimeout(() => {
      setIndex((i) => Math.min(i + 1, questions.length - 1));
      window.scrollTo({ top: 0 });
    }, 150);
  };

  const isCorrect = (q: TakkenQuestion) => {
    if (q.isAllCorrect) return true; // 全員正解扱いの問題は得点になる
    const answer = run.answers[q.id];
    return answer !== undefined && q.correctChoices.includes(answer);
  };

  const score = useMemo(
    () => questions.filter((q) => isCorrect(q)).length,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [questions, run.answers],
  );

  const categoryRows = useMemo(() => {
    return studyOrder.map((cat) => {
      const inCategory = questions.filter((q) => q.category === cat.category);
      const correct = inCategory.filter((q) => isCorrect(q)).length;
      return {
        category: cat.category,
        targetScore: scaleTarget(cat.targetScore, inCategory.length, cat.fullMarks),
        total: inCategory.length,
        correct,
      };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [questions, run.answers]);

  if (showResult) {
    // 50問そろわない年度は50問満点に換算して合格ラインと比べる。
    const fullScale = toFullScale(score, questions.length);
    const isPartial = questions.length < 50;
    const gap = (line: number) => Math.round((line - fullScale) * 10) / 10;
    const passed = fullScale >= passLine.safe;
    const passedMin = fullScale >= passLine.min;

    return (
      <div className="min-h-screen bg-slate-100 px-4 py-6 text-slate-900">
        <div className="mx-auto max-w-3xl">
          <h1 className="text-xl font-bold text-slate-950">
            模試結果（{exam.year}）
          </h1>

          <div
            className={`mt-4 rounded-lg border p-4 text-center ${
              passed
                ? "border-emerald-200 bg-emerald-50"
                : passedMin
                  ? "border-amber-200 bg-amber-50"
                  : "border-rose-200 bg-rose-50"
            }`}
          >
            <p className="text-4xl font-bold text-slate-950">
              {score}
              <span className="text-xl text-slate-500">
                /{questions.length}点
              </span>
            </p>
            {isPartial ? (
              <p className="mt-1 text-sm font-bold text-slate-700">
                50問に換算すると{fullScale}点
                <span className="block text-xs font-normal text-slate-500">
                  法改正で今の法律と正誤が変わる{50 - questions.length}
                  問を除いた{questions.length}問の模試です
                </span>
              </p>
            ) : null}
            <p className="mt-2 text-sm leading-6 text-slate-700">
              {passed
                ? `目標の${passLine.safe}点を超えています。本番でも合格圏です。`
                : passedMin
                  ? `過去10年の合格ライン（${passLine.min}〜${passLine.max}点）の範囲内。目標の${passLine.safe}点まであと${gap(passLine.safe)}点。`
                  : `合格ライン（最低${passLine.min}点）まであと${gap(passLine.min)}点。弱点科目を復習しましょう。`}
            </p>
            {timeUp ? (
              <p className="mt-1 text-xs text-slate-500">
                （制限時間 {minutes}分 が経過したため自動採点）
              </p>
            ) : null}
          </div>

          <div className="mt-4 space-y-2">
            {categoryRows.map((row) => {
              const reached = row.correct >= row.targetScore;
              return (
                <div
                  className="flex items-center justify-between gap-2 rounded-lg bg-white px-3 py-2 text-sm shadow-sm"
                  key={row.category}
                >
                  <span className="font-bold text-slate-950">
                    {row.category}
                  </span>
                  <span
                    className={reached ? "text-emerald-700" : "text-rose-700"}
                  >
                    {row.correct}/{row.total}点
                    <span className="text-slate-500">
                      （目標{row.targetScore}）
                    </span>
                  </span>
                </div>
              );
            })}
          </div>

          {/* 問ごとの正誤。間違えた問は自分の答えと正解を並べ、
              そのまま解説へ飛べるようにする。復習の起点になる画面。 */}
          <div className="mt-6">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-base font-bold text-slate-950">
                問ごとの結果
              </h2>
              <button
                className="min-h-9 rounded-lg border border-slate-300 bg-white px-3 text-xs font-bold text-slate-700"
                onClick={() => setWrongOnly((previous) => !previous)}
                type="button"
              >
                {wrongOnly ? "すべて表示" : "間違えた問だけ"}
              </button>
            </div>

            <ul className="mt-2 space-y-2">
              {questions
                .filter((item) => !wrongOnly || !isCorrect(item))
                .map((item) => {
                  const chosen = run.answers[item.id];
                  const ok = isCorrect(item);
                  return (
                    <li
                      className={`rounded-lg border px-3 py-2 ${
                        ok
                          ? "border-slate-200 bg-white"
                          : "border-rose-200 bg-rose-50"
                      }`}
                      key={item.id}
                    >
                      <div className="flex items-center justify-between gap-2 text-sm">
                        <span className="font-bold text-slate-950">
                          問{item.number}
                          <span className="ml-2 text-xs font-medium text-slate-500">
                            {item.category}
                          </span>
                        </span>
                        <span
                          className={`text-xs font-bold ${
                            ok ? "text-emerald-700" : "text-rose-700"
                          }`}
                        >
                          {ok ? "正解" : "不正解"}
                        </span>
                      </div>

                      {ok ? null : (
                        <p className="mt-1 text-xs text-slate-700">
                          あなたの答え{" "}
                          <span className="font-bold text-rose-700">
                            {chosen === undefined ? "無回答" : chosen}
                          </span>
                          {"　"}正解{" "}
                          <span className="font-bold text-emerald-700">
                            {item.correctChoices.join("・")}
                          </span>
                        </p>
                      )}

                      <a
                        className="mt-1 inline-block text-xs font-bold text-sky-700 underline"
                        href={item.externalExplanationUrl}
                        onClick={() => {
                          trackMetric("mock_result_explanation", {
                            correct: ok,
                            exam_id: run.examId,
                            question_number: item.number,
                          });
                        }}
                        rel="noreferrer"
                        target="_blank"
                      >
                        解答解説を見る（{item.externalExplanationName}）
                      </a>
                    </li>
                  );
                })}
            </ul>
          </div>

          <p className="mt-4 text-xs leading-5 text-slate-500">
            「終了」を押すと、回答した{answeredCount}
            問が学習履歴に残ります。
          </p>

          <div className="mt-3 grid grid-cols-2 gap-3">
            <button
              className="min-h-12 rounded-lg border border-slate-300 bg-white px-4 text-sm font-bold text-slate-700"
              onClick={() => {
                trackMetric("mock_result_back", {
                  answered_count: answeredCount,
                  exam_id: run.examId,
                  score,
                });
                setShowResult(false);
              }}
              disabled={timeUp}
              type="button"
            >
              {timeUp ? "時間切れ" : "問題に戻る"}
            </button>
            <button
              className="min-h-12 rounded-lg bg-sky-700 px-4 text-base font-bold text-white"
              onClick={() => onCommit(run)}
              type="button"
            >
              終わって記録に残す
            </button>
          </div>

          {/* 記録に残したうえで、この年度の誤答だけをドリルで解き直す。
              採点画面から復習に直行できるようにする導線。 */}
          <div className="mt-3">
            <button
              className="min-h-12 w-full rounded-lg border border-sky-300 bg-sky-50 px-4 text-sm font-bold text-sky-800"
              onClick={() => {
                trackMetric("mock_review_wrong", {
                  exam_id: run.examId,
                  score,
                  wrong_count: questions.length - score,
                });
                onCommit(run, { reviewWrongOf: run.examId });
              }}
              type="button"
            >
              終わって、この模試の誤答{questions.length - score}問を解き直す
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-100 pb-28 text-slate-900">
      <header className="sticky top-0 z-10 border-b border-slate-200 bg-white px-4 py-3">
        <div className="mx-auto flex max-w-3xl items-center justify-between gap-3">
          <div>
            <p className="text-sm font-bold text-amber-700">
              模試 {exam.year} ・ 残り {formatRemaining(remaining)}
            </p>
            <p className="text-xs text-slate-500">
              回答 {answeredCount}/{questions.length}問
              ・正解・不正解は採点まで表示されません
            </p>
          </div>
          <div className="flex items-center gap-2">
            {/* 本番は解きやすい科目から着手する。宅建業法(問26)から始めるのに
                「次へ」を25回押さずに済むよう、問番号で直接飛べるようにする。 */}
            <label className="flex items-center gap-1 text-xs text-slate-600">
              <span className="sr-only">問番号へ移動</span>
              <select
                className="min-h-10 rounded-lg border border-slate-300 bg-white px-2 text-xs font-bold text-slate-700"
                onChange={(event) => {
                  const nextIndex = Number(event.target.value);
                  trackMetric("mock_navigate", {
                    direction: "jump",
                    exam_id: run.examId,
                    question_index: nextIndex + 1,
                  });
                  setIndex(nextIndex);
                  window.scrollTo({ top: 0 });
                }}
                value={index}
              >
                {questions.map((item, itemIndex) => (
                  <option key={item.id} value={itemIndex}>
                    問{item.number}
                    {run.answers[item.id] === undefined ? "" : " ✓"}
                  </option>
                ))}
              </select>
            </label>
            <button
              className="min-h-10 rounded-lg border border-slate-300 bg-white px-3 text-xs font-bold text-slate-700"
                onClick={() => {
                if (
                  window.confirm(
                    "模試を中断して、この模試の回答を消します。よろしいですか？",
                  )
                ) {
                  trackMetric("mock_abort_confirm", {
                    answered_count: answeredCount,
                    elapsed_sec: elapsedMockSeconds(run.startedAt),
                    exam_id: run.examId,
                  });
                  onAbort();
                } else {
                  trackMetric("mock_abort_cancel", {
                    answered_count: answeredCount,
                    elapsed_sec: elapsedMockSeconds(run.startedAt),
                    exam_id: run.examId,
                  });
                }
              }}
              type="button"
            >
              中断
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-3xl px-4 pt-4">
        <section className="rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
          <div className="flex items-center justify-between gap-2 text-sm">
            <span className="rounded-md border border-amber-200 bg-amber-50 px-2.5 py-1 font-bold text-amber-700">
              問{question.number}
            </span>
            <span className="text-slate-500">
              {index + 1}/{questions.length}
            </span>
          </div>

          {hasUnreadableCorrectChoice(question) ? (
            <p className="mt-3 rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm leading-6 text-rose-800">
              この問題は公式PDFがスキャン画像で、正解の選択肢がOCRで読み取れませんでした。正解を選ぶことができないため、採点では不正解になります。
            </p>
          ) : null}

          <div className="mt-3 whitespace-pre-wrap break-words rounded-lg border border-slate-200 bg-slate-50 p-4 text-base leading-7 text-slate-950">
            {formatQuestionText(question.questionText)}
          </div>

          <div className="mt-4 grid grid-cols-4 gap-2">
            {[1, 2, 3, 4].map((choice) => (
              <button
                className={`min-h-14 rounded-lg border text-xl font-bold transition ${
                  selected === choice
                    ? "border-amber-500 bg-amber-50 text-amber-700"
                    : "border-slate-300 bg-white text-slate-900 shadow-sm"
                }`}
                key={choice}
                onClick={() => select(choice)}
                type="button"
              >
                {choice}
              </button>
            ))}
          </div>
        </section>

        <button
          className="mt-4 min-h-12 w-full rounded-lg border border-amber-200 bg-amber-50 px-4 text-sm font-bold text-amber-700"
          onClick={() => {
            const unanswered = questions.length - answeredCount;
            if (
              unanswered === 0 ||
              window.confirm(
                `まだ解答していない問題が${unanswered}問あります。採点しますか？`,
              )
            ) {
              trackMetric("mock_score_view", {
                answered_count: answeredCount,
                exam_id: run.examId,
                source: "manual",
                unanswered_count: unanswered,
              });
              setShowResult(true);
            } else {
              trackMetric("mock_score_cancel", {
                answered_count: answeredCount,
                exam_id: run.examId,
                unanswered_count: unanswered,
              });
            }
          }}
          type="button"
        >
          採点する
        </button>
      </main>

      <nav
        className="fixed inset-x-0 bottom-0 z-10 border-t border-slate-200 bg-white/95 px-4 pt-2 shadow-[0_-8px_24px_rgba(15,23,42,0.08)] backdrop-blur"
        style={{ paddingBottom: "calc(0.5rem + env(safe-area-inset-bottom))" }}
      >
        <div className="mx-auto grid max-w-3xl grid-cols-[1fr_2fr] gap-2">
          <button
            className="min-h-12 rounded-lg border border-slate-300 bg-white px-4 text-base font-bold text-slate-700"
            onClick={() => {
              trackMetric("mock_navigate", {
                direction: "prev",
                exam_id: run.examId,
                question_index: index + 1,
              });
              setIndex((i) => Math.max(i - 1, 0));
              window.scrollTo({ top: 0 });
            }}
            type="button"
          >
            前へ
          </button>
          <button
            className="min-h-12 rounded-lg bg-sky-700 px-4 text-base font-bold text-white"
            onClick={() => {
              trackMetric("mock_navigate", {
                direction: "next",
                exam_id: run.examId,
                question_index: index + 1,
              });
              setIndex((i) => Math.min(i + 1, questions.length - 1));
              window.scrollTo({ top: 0 });
            }}
            type="button"
          >
            次へ
          </button>
        </div>
      </nav>
    </div>
  );
}
