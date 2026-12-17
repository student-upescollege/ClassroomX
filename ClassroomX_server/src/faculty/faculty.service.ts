import { Body, ForbiddenException, Injectable, NotFoundException, Param, BadRequestException } from '@nestjs/common';
import { GetDecodedToken } from 'src/auth/decorator';
import { PrismaService } from 'src/prisma/prisma.service';
import { ConfigService } from '@nestjs/config';
import { CreateClassroomDto, CreateLiveCodingSessionDto } from './dto';
import { ChatOpenAI } from '@langchain/openai';
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { z } from 'zod';

@Injectable()
export class FacultyService {
  private model: ChatOpenAI;

  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
  ) {
    this.model = new ChatOpenAI({
      modelName: this.config.get<string>('MODEL_NAME') ?? 'gpt-4o',
      openAIApiKey: this.config.get<string>('OPENAI_API_KEY'),
      temperature: 0.6,
    });
  }

  async getFC(@GetDecodedToken() user: { id: number; email: string }) {
    try {
      const faculty = await this.prisma.faculty.findUnique({
        where: {
          employeeID: user.id,
        },
        omit: {
          password: true,
        },
      });

      if (!faculty) throw new ForbiddenException('User Not Found');

      return faculty;
    } catch (error) {
      console.log(error);
      throw error;
    }
  }

  async createClassroom(
    @Body() body: CreateClassroomDto,
    @GetDecodedToken() user: { id: number; email: string },
  ) {
    try {
      const faculty = await this.prisma.faculty.findUnique({ where: { employeeID: user.id } });
      if (!faculty) throw new ForbiddenException('Only faculty can create classrooms');

      const classroom = await this.prisma.classroom.create({
        data: {
          course: body.course,
          semester: body.semester,
          faculty: { connect: { employeeID: user.id } },
          batches: {
            create: body.batches.map((batch) => ({
              batch: {
                connectOrCreate: {
                  where: {
                    semester_batchId: {
                      semester: batch.semester,
                      batchId: batch.batchId,
                    },
                  },
                  create: { semester: batch.semester, batchId: batch.batchId },
                },
              },
            })),
          },
        },
        include: { batches: true },
      });

      if (!classroom) throw new Error('Something went wrong');

      return classroom;
    } catch (error) {
      console.log(error);
      throw error;
    }
  }

  async getClassrooms(@GetDecodedToken() user: { id: number; email: string }) {
    try {
      const classrooms = await this.prisma.classroom.findMany({
        where: {
          facultyID: user.id,
        },
        include: {
          batches: true,
          sessions: {
            select: { id: true, title: true, isActive: true, endTime: true },
          },
          enrollments: {
            select: { id: true, status: true },
          },
        },
      });

      return classrooms.map(({ enrollments, ...cls }) => ({
        ...cls,
        pendingEnrollmentsCount: enrollments.filter((e) => e.status === 'PENDING').length,
        approvedEnrollmentsCount: enrollments.filter((e) => e.status === 'APPROVED').length,
      }));
    } catch (error) {
      console.log(error);
    }
  }

  async getClassroom(@Param() params: any) {
    try {
      const classroom = await this.prisma.classroom.findUnique({
        where: {
          id: Number(params.id),
        },
        include: {
          batches: true,
          enrollments: {
            include: {
              student: {
                select: {
                  sap: true,
                  firstName: true,
                  lastName: true,
                  email: true,
                  roll: true,
                  batchId: true,
                  semester: true,
                },
              },
            },
            orderBy: { createdAt: 'desc' },
          },
          sessions: {
            include: {
              questions: {
                include: {
                  testCases: true,
                },
              },
              faculty: {
                select: {
                  employeeID: true,
                  firstName: true,
                  lastName: true,
                  email: true,
                },
              },
              _count: {
                select: {
                  students: true,
                  submissions: true,
                },
              },
            },
            orderBy: {
              createdAt: 'desc',
            },
          },
        },
      });

      if (!classroom) throw new Error('Not Found');

      const weight: Record<string, number> = { PENDING: 0, APPROVED: 1, REJECTED: 2 };
      classroom.enrollments.sort(
        (a, b) => (weight[a.status] ?? 9) - (weight[b.status] ?? 9),
      );
      return classroom;
    } catch (error) {
      console.log(error);
    }
  }

  async updateEnrollmentStatus(
    classroomIdStr: string,
    enrollmentIdStr: string,
    status: 'APPROVED' | 'REJECTED',
    user: { id: number; email: string },
  ) {
    const classroomId = Number(classroomIdStr);
    const enrollmentId = Number(enrollmentIdStr);
    if (Number.isNaN(classroomId) || Number.isNaN(enrollmentId)) {
      throw new BadRequestException('Invalid classroom or enrollment ID');
    }
    if (status !== 'APPROVED' && status !== 'REJECTED') {
      throw new BadRequestException('Status must be APPROVED or REJECTED');
    }

    const classroom = await this.prisma.classroom.findUnique({ where: { id: classroomId } });
    if (!classroom) throw new NotFoundException('Classroom not found');
    if (classroom.facultyID !== user.id) {
      throw new ForbiddenException('You can only manage enrollments for your own classrooms');
    }

    const existing = await this.prisma.classroomEnrollment.findFirst({
      where: { id: enrollmentId, classroomId },
    });
    if (!existing) throw new NotFoundException('Enrollment request not found');

    return this.prisma.classroomEnrollment.update({
      where: { id: enrollmentId },
      data: { status },
      include: {
        student: {
          select: {
            sap: true,
            firstName: true,
            lastName: true,
            email: true,
            roll: true,
            batchId: true,
            semester: true,
          },
        },
      },
    });
  }

  async approveAllEnrollments(
    classroomIdStr: string,
    user: { id: number; email: string },
  ) {
    const classroomId = Number(classroomIdStr);
    if (Number.isNaN(classroomId)) {
      throw new BadRequestException('Invalid classroom ID');
    }

    const classroom = await this.prisma.classroom.findUnique({ where: { id: classroomId } });
    if (!classroom) throw new NotFoundException('Classroom not found');
    if (classroom.facultyID !== user.id) {
      throw new ForbiddenException('You can only approve enrollments for your own classrooms');
    }

    const result = await this.prisma.classroomEnrollment.updateMany({
      where: { classroomId, status: 'PENDING' },
      data: { status: 'APPROVED' },
    });

    return { approvedCount: result.count };
  }

  async createLiveCodingSession(
    @Body() body: CreateLiveCodingSessionDto,
    @GetDecodedToken() user: { id: number; email: string },
  ) {
    try {
      // Calculate total score from all questions
      const totalScore = body.questions.reduce(
        (sum, question) => sum + question.score,
        0,
      );

      // Create the live coding session with nested questions and test cases
      const session = await this.prisma.liveCodingSession.create({
        data: {
          title: body.title,
          description: body.description,
          startTime: body.startTime,
          endTime: body.endTime,
          totalScore: totalScore,
          showResultsImmediately: body.showResultsImmediately ?? true,
          classroom: { connect: { id: body.classroomId } },
          faculty: { connect: { employeeID: user.id } },
          questions: {
            create: body.questions.map((question) => ({
              title: question.title,
              description: question.description ?? '',
              score: question.score,
              type: question.type ?? 'CODING',
              options: question.options ?? [],
              functionName: question.functionName ?? null,
              parameters: question.parameters ?? null,
              returnType: question.returnType ?? null,
              aiEnabled: question.type === 'CODING' ? (question.aiEnabled ?? false) : false,
              aiMaxUses: question.type === 'CODING' ? (question.aiMaxUses ?? 3) : 3,
              testCases: {
                create: question.testCases.map((testCase) => ({
                  input: testCase.input,
                  expectedOutput: testCase.expectedOutput,
                  isHidden: testCase.isHidden,
                })),
              },
            })),
          },
        },
        include: {
          questions: {
            include: {
              testCases: true,
            },
          },
          classroom: true,
          faculty: {
            select: {
              employeeID: true,
              firstName: true,
              lastName: true,
              email: true,
            },
          },
        },
      });

      if (!session) throw new Error('Failed to create session');

      return session;
    } catch (error) {
      console.log(error);
      throw error;
    }
  }

  async toggleShowResults(sessionId: string, user: { id: number; email: string }) {
    try {
      const session = await this.prisma.liveCodingSession.findUnique({
        where: { id: Number(sessionId) },
      });

      if (!session) throw new NotFoundException('Session not found');
      if (session.facultyId !== user.id) throw new ForbiddenException('Not your session');

      const updated = await this.prisma.liveCodingSession.update({
        where: { id: Number(sessionId) },
        data: { showResultsImmediately: !session.showResultsImmediately },
        select: { id: true, showResultsImmediately: true },
      });

      return updated;
    } catch (error) {
      console.log(error);
      throw error;
    }
  }

  async deleteSession(sessionId: string, user: { id: number; email: string }) {
    try {
      const session = await this.prisma.liveCodingSession.findUnique({
        where: { id: Number(sessionId) },
      });

      if (!session) throw new NotFoundException('Session not found');
      if (session.facultyId !== user.id) throw new ForbiddenException('Not your session');

      await this.prisma.liveCodingSession.delete({ where: { id: Number(sessionId) } });

      return { message: 'Session deleted' };
    } catch (error) {
      console.log(error);
      throw error;
    }
  }

  async deleteClassroom(classroomId: string, user: { id: number; email: string }) {
    try {
      const classroom = await this.prisma.classroom.findUnique({
        where: { id: Number(classroomId) },
      });

      if (!classroom) throw new NotFoundException('Classroom not found');
      if (classroom.facultyID !== user.id) throw new ForbiddenException('Not your classroom');

      await this.prisma.classroom.delete({ where: { id: Number(classroomId) } });

      return { message: 'Classroom deleted' };
    } catch (error) {
      console.log(error);
      throw error;
    }
  }

  async saveQuestionToBank(body: {
    bankTag: string;
    bankLabel?: string;
    bankDescription?: string;
    question: {
      title: string;
      description: string;
      type: string;
      difficulty: string;
      defaultScore: number;
      tags: string[];
      options?: string[];
      functionName?: string;
      parameters?: any;
      returnType?: string;
      authorLabel?: string;
      testCases: { input: string; expectedOutput: string; isHidden: boolean }[];
    };
  }) {
    const { bankTag, bankLabel, bankDescription, question } = body;

    const bank = await this.prisma.questionBank.upsert({
      where: { tag: bankTag },
      update: {},
      create: {
        tag: bankTag,
        label: bankLabel || bankTag,
        description: bankDescription || '',
      },
    });

    const created = await this.prisma.bankQuestion.create({
      data: {
        bankId: bank.id,
        title: question.title,
        description: question.description,
        type: question.type as any,
        difficulty: question.difficulty as any,
        defaultScore: question.defaultScore,
        tags: question.tags ?? [],
        options: question.options ?? [],
        functionName: question.functionName ?? null,
        parameters: question.parameters ?? undefined,
        returnType: question.returnType ?? null,
        authorLabel: question.authorLabel ?? null,
        testCases: { create: question.testCases },
      },
    });

    return { bank, question: created };
  }

  async getQuestionBanks() {
    return this.prisma.questionBank.findMany({
      include: {
        questions: {
          include: { testCases: true },
          orderBy: { createdAt: 'desc' },
        },
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  async deleteQuestionBank(bankId: string) {
    const id = Number(bankId);
    const bank = await this.prisma.questionBank.findUnique({ where: { id } });
    if (!bank) throw new NotFoundException('Bank not found');
    await this.prisma.questionBank.delete({ where: { id } });
    return { message: 'Bank deleted' };
  }

  async deleteBankQuestion(questionId: string) {
    const id = Number(questionId);
    const question = await this.prisma.bankQuestion.findUnique({ where: { id } });
    if (!question) throw new NotFoundException('Question not found');
    await this.prisma.bankQuestion.delete({ where: { id } });
    return { message: 'Question deleted' };
  }

  async generateQuestion(description: string, type: 'CODING' | 'MCQ') {
    if (!description || !description.trim()) {
      throw new BadRequestException(
        'Please provide a problem description first so the AI has context to generate a question.',
      );
    }

    const PARAM_TYPE = z.enum(['number', 'string', 'boolean', 'number[]', 'string[]', 'number[][]', 'string[][]']);

    const codingSchema = z.object({
      title:        z.string().describe('Short, clear title for the question'),
      description:  z.string().describe('Well-formatted problem statement with constraints and 1-2 examples'),
      functionName: z.string().describe('camelCase JavaScript function name the student must implement'),
      returnType:   PARAM_TYPE.describe('Return type of the function'),
      parameters:   z.array(z.object({
        name: z.string().describe('Parameter name'),
        type: PARAM_TYPE.describe('Parameter type'),
      })).describe('Function parameters'),
      testCase1: z.object({ input: z.string().describe('JSON array of arguments — one element per parameter. Single number: [5]. Single array param: [[1,2,3]]. Array+number: [[1,2,3],5]. NEVER bare [1,2,3] for a list param.'), expectedOutput: z.string().describe('Exact return value as string, no quotes') }).describe('Visible test case — simple example (isHidden will be false)'),
      testCase2: z.object({ input: z.string().describe('JSON array of arguments — one element per parameter. Single number: [5]. Single array param: [[1,2,3]]. Array+number: [[1,2,3],5]. NEVER bare [1,2,3] for a list param.'), expectedOutput: z.string().describe('Exact return value as string, no quotes') }).describe('Visible test case — simple example (isHidden will be false)'),
      testCase3: z.object({ input: z.string().describe('JSON array of arguments — one element per parameter. Single number: [5]. Single array param: [[1,2,3]]. Array+number: [[1,2,3],5]. NEVER bare [1,2,3] for a list param.'), expectedOutput: z.string().describe('Exact return value as string, no quotes') }).describe('Hidden test case — edge case (isHidden will be true)'),
      testCase4: z.object({ input: z.string().describe('JSON array of arguments — one element per parameter. Single number: [5]. Single array param: [[1,2,3]]. Array+number: [[1,2,3],5]. NEVER bare [1,2,3] for a list param.'), expectedOutput: z.string().describe('Exact return value as string, no quotes') }).describe('Hidden test case — edge case (isHidden will be true)'),
    });

    const mcqSchema = z.object({
      title:        z.string().describe('The question text — a complete sentence ending with ?'),
      description:  z.string().describe('Optional code snippet or context; empty string if not needed'),
      options:      z.array(z.string()).length(4).describe('Exactly 4 distinct answer options'),
      correctIndex: z.number().int().min(0).max(3).describe('0-based index of the correct option (0=A, 1=B, 2=C, 3=D)'),
    });

    const systemPrompt =
      type === 'CODING'
        ? `You are an expert programming instructor creating a coding question for a live coding exam platform.
The student will write a function to solve the problem. You define the function signature and test cases.

Rules:
- Generate exactly 4 test cases: first 2 with isHidden false (simple visible examples), last 2 with isHidden true (edge cases)
- Input is a JSON array where each element is one argument passed to the function, in parameter order
- A single number param:        [5]
- A single array param:         [[3,1,4,1,5]]      ← outer [] = args list, inner [] = the array value
- A single 2D array param:      [[[1,2],[3,4]]]
- Two params (array + number):  [[3,1,4,1,5],7]
- Two array params:             [[1,2,3],[4,5,6]]
- NEVER write a bare array like [3,1,4,1,5] for a list param — always wrap it: [[3,1,4,1,5]]
- expectedOutput must be the exact string the function returns (no extra text, no quotes around strings)
- functionName must be a valid camelCase JavaScript identifier
- description should include constraints (e.g. array length limits, value ranges) and 1-2 examples`
        : `You are an expert instructor creating a multiple-choice question for a coding/CS exam.

Rules:
- title is the question itself (a complete sentence ending with ?)
- Provide exactly 4 distinct, plausible options — only one is correct
- Make distractors realistic (common misconceptions, off-by-one values, similar-sounding terms)
- description can include a code snippet or context if needed, or be an empty string`;

    const userPrompt =
      type === 'CODING'
        ? `Problem description: ${description.trim()}\n\nGenerate the coding question.`
        : `Topic/description: ${description.trim()}\n\nGenerate the MCQ question.`;

    try {
      if (type === 'CODING') {
        const structured = this.model.withStructuredOutput(codingSchema, { name: 'coding_question', method: 'functionCalling' });
        const result = await structured.invoke([
          new SystemMessage(systemPrompt),
          new HumanMessage(userPrompt),
        ]);
        return {
          type: 'CODING',
          title: result.title,
          description: result.description,
          functionName: result.functionName,
          returnType: result.returnType,
          parameters: result.parameters,
          testCases: [
            { ...result.testCase1, isHidden: false },
            { ...result.testCase2, isHidden: false },
            { ...result.testCase3, isHidden: true },
            { ...result.testCase4, isHidden: true },
          ],
        };
      } else {
        const structured = this.model.withStructuredOutput(mcqSchema, { name: 'mcq_question', method: 'functionCalling' });
        const result = await structured.invoke([
          new SystemMessage(systemPrompt),
          new HumanMessage(userPrompt),
        ]);
        return {
          type: 'MCQ',
          title: result.title,
          description: result.description,
          options: result.options,
          correctLetter: String.fromCharCode(65 + result.correctIndex),
        };
      }
    } catch (err: any) {
      console.error('AI generation error:', err?.message ?? err);
      throw new BadRequestException('AI generation failed. Please try again or fill the question manually.');
    }
  }

  async getSessionProctorLogs(sessionId: string) {
    const id = Number(sessionId);
    const logs = await this.prisma.proctorLog.findMany({
      where: { sessionId: id },
      select: {
        type: true,
        createdAt: true,
        content: true,
        student: { select: { sap: true, firstName: true, lastName: true } },
      },
      orderBy: { createdAt: 'asc' },
    });

    // Group by student, then by event type with timestamps
    const byStudent = new Map<number, {
      sap: number; firstName: string; lastName: string;
      events: { type: string; entries: { timestamp: string; content: string | null }[] }[];
    }>();

    for (const log of logs) {
      const sap = log.student.sap;
      if (!byStudent.has(sap)) {
        byStudent.set(sap, {
          sap,
          firstName: log.student.firstName,
          lastName: log.student.lastName,
          events: [],
        });
      }
      const entry = byStudent.get(sap)!;
      let ev = entry.events.find(e => e.type === log.type);
      if (!ev) { ev = { type: log.type, entries: [] }; entry.events.push(ev); }
      ev.entries.push({ timestamp: log.createdAt.toISOString(), content: log.content ?? null });
    }

    return Array.from(byStudent.values()).map(s => ({
      ...s,
      totalViolations: s.events.reduce((sum, e) => sum + e.entries.length, 0),
    }));
  }

  async getSessionSubmissions(sessionId: string) {
    try {
      const id = Number(sessionId);

      // Fetch session with questions
      const session = await this.prisma.liveCodingSession.findUnique({
        where: { id },
        select: {
          id: true,
          title: true,
          description: true,
          startTime: true,
          endTime: true,
          totalScore: true,
          isActive: true,
          questions: {
            select: {
              id: true,
              title: true,
              score: true,
            },
          },
        },
      });

      if (!session) throw new Error('Session not found');

      // Fetch all submissions for this session
      const submissions = await this.prisma.codeSubmission.findMany({
        where: { sessionId: id },
        include: {
          student: {
            select: {
              sap: true,
              firstName: true,
              lastName: true,
              email: true,
            },
          },
          question: {
            select: {
              id: true,
              title: true,
              score: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      });

      // Fetch all approved students enrolled in this classroom
      const sessionRecord = await this.prisma.liveCodingSession.findUnique({ where: { id }, select: { classroomId: true } });
      const classroomWithStudents = await this.prisma.classroom.findUnique({
        where: { id: sessionRecord!.classroomId },
        select: {
          enrollments: {
            where: { status: 'APPROVED' },
            select: {
              student: {
                select: { sap: true, firstName: true, lastName: true, email: true },
              },
            },
          },
        },
      });

      const approvedStudents = classroomWithStudents?.enrollments.map((e) => e.student) ?? [];
      const uniqueStudentsMap = new Map<number, (typeof approvedStudents)[number]>();
      for (const st of approvedStudents) {
        uniqueStudentsMap.set(st.sap, st);
      }
      const allStudents = Array.from(uniqueStudentsMap.values());

      return {
        session,
        submissions,
        allStudents,
      };
    } catch (error) {
      console.log(error);
      throw error;
    }
  }

  async generateSessionInsights(
    sessionId: string,
    user: { id: number; email: string },
  ) {
    const id = Number(sessionId);
    if (Number.isNaN(id)) {
      throw new BadRequestException('Invalid session ID');
    }

    const session = await this.prisma.liveCodingSession.findUnique({
      where: { id },
      include: {
        questions: {
          include: {
            testCases: { select: { id: true, input: true, expectedOutput: true, isHidden: true } },
          },
        },
        classroom: {
          include: {
            enrollments: {
              where: { status: 'APPROVED' },
              select: { studentId: true },
            },
          },
        },
        submissions: {
          include: {
            student: { select: { sap: true, firstName: true, lastName: true } },
          },
        },
      },
    });

    if (!session) throw new NotFoundException('Session not found');
    if (session.facultyId !== user.id) {
      throw new ForbiddenException('You can only analyze your own session');
    }
    if (!session.submissions.length) {
      throw new BadRequestException('No student submissions recorded yet for this session.');
    }

    const enrolledSaps = new Set(
      session.classroom.enrollments.map((e) => e.studentId),
    );
    const submittedSaps = new Set(session.submissions.map((s) => s.studentId));
    for (const sap of submittedSaps) enrolledSaps.add(sap);

    const scoreByStudent = new Map<number, number>();
    for (const sub of session.submissions) {
      scoreByStudent.set(sub.studentId, (scoreByStudent.get(sub.studentId) ?? 0) + sub.score);
    }
    const attemptedScores = Array.from(scoreByStudent.values());
    const avgStudentScore = attemptedScores.length
      ? Number((attemptedScores.reduce((a, b) => a + b, 0) / attemptedScores.length).toFixed(1))
      : 0;

    // Deterministic per-question breakdown computed directly from database rows
    const questionStats = session.questions.map((q) => {
      const qSubs = session.submissions.filter((s) => s.questionId === q.id);
      const fullPassCount = qSubs.filter((s) => s.isSuccessful).length;
      const partialCount = qSubs.filter((s) => !s.isSuccessful && s.score > 0).length;
      const failCount = qSubs.filter((s) => !s.isSuccessful && s.score === 0).length;
      const avgQScore = qSubs.length
        ? Number((qSubs.reduce((sum, s) => sum + s.score, 0) / qSubs.length).toFixed(1))
        : 0;
      const passRatePct = qSubs.length ? Math.round((fullPassCount / qSubs.length) * 100) : 0;

      const failedSamples = qSubs
        .filter((s) => !s.isSuccessful)
        .slice(0, 4)
        .map((s) => ({
          language: s.language,
          score: `${s.score}/${q.score}`,
          error: s.error ? s.error.slice(0, 180) : null,
          snippet: s.code ? s.code.slice(0, 280) : s.output?.slice(0, 180) ?? '',
        }));

      return {
        questionId: q.id,
        title: q.title,
        type: q.type,
        maxScore: q.score,
        attempts: qSubs.length,
        fullPassCount,
        partialCount,
        failCount,
        avgScore: avgQScore,
        passRatePct,
        failedSamples,
      };
    });

    const apiKey = this.config.get<string>('OPENAI_API_KEY');
    if (!apiKey || apiKey.startsWith('sk-...')) {
      throw new BadRequestException('OPENAI_API_KEY is not configured on the backend server.');
    }

    const insightsSchema = z.object({
      overallHealth: z.enum(['Strong', 'Moderate', 'Needs Attention']),
      executiveSummary: z.string().describe('2-3 concise sentences summarizing cohort performance and key bottleneck'),
      hardestQuestions: z.array(
        z.object({
          questionTitle: z.string(),
          conceptArea: z.string().describe('Short CS concept name e.g. Binary Search Bounds, SQL Joins'),
          failureSummary: z.string().describe('Exact pass/fail observation from metrics'),
          whyStudentsStruggled: z.string().describe('Root cause observed in submitted code/answers'),
        }),
      ).max(5),
      commonCodingMistakes: z.array(
        z.object({
          mistakeTitle: z.string(),
          frequencyNote: z.string(),
          exampleSymptom: z.string().describe('Concrete error, edge case, or logic bug seen in submissions'),
          fixGuidance: z.string().describe('Clear fix or mental model to explain'),
        }),
      ).max(5),
      topicsToReteach: z.array(
        z.object({
          topic: z.string(),
          priority: z.enum(['High', 'Medium', 'Low']),
          teachingRecommendation: z.string().describe('Actionable instruction plan for the next lab/lecture'),
          suggestedExercise: z.string().describe('Short follow-up practice problem idea'),
        }),
      ).max(4),
      quickWins: z.array(z.string()).max(4),
    });

    const digest = questionStats.map((qs) => ({
      title: qs.title,
      type: qs.type,
      attempts: qs.attempts,
      fullPass: qs.fullPassCount,
      partial: qs.partialCount,
      zeroScore: qs.failCount,
      passRatePct: qs.passRatePct,
      avgScore: `${qs.avgScore}/${qs.maxScore}`,
      failedSamples: qs.failedSamples,
    }));

    const prompt = `Session: "${session.title}"
Enrolled students: ${enrolledSaps.size}, Attempted: ${submittedSaps.size}, Avg score: ${avgStudentScore}/${session.totalScore}

Per-question analytics & failed submission samples:
${JSON.stringify(digest, null, 2)}`;

    try {
      const structured = this.model.withStructuredOutput(insightsSchema, {
        name: 'class_insights',
        method: 'functionCalling',
      });
      const insights = await structured.invoke([
        new SystemMessage(
          'You are an experienced Computer Science lab instructor analyzing an exam cohort. Rely strictly on the metrics and code samples provided. Identify which questions and concepts students failed most, recurring coding/conceptual mistakes, and specific topics to reteach. Keep points concrete and concise.',
        ),
        new HumanMessage(prompt),
      ]);

      return {
        generatedAt: new Date().toISOString(),
        metrics: {
          totalEnrolled: enrolledSaps.size,
          studentsAttempted: submittedSaps.size,
          totalSubmissions: session.submissions.length,
          avgStudentScore,
          totalSessionScore: session.totalScore,
          questionBreakdown: questionStats.map(({ failedSamples: _omit, ...rest }) => rest),
        },
        insights,
      };
    } catch (err: any) {
      console.error('AI class insights error:', err?.message ?? err);
      throw new BadRequestException(
        err?.message || 'AI class insights generation failed. Please try again.',
      );
    }
  }
}
